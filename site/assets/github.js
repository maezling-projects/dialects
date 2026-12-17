// GitHub API の薄いラッパー。作業者用の画面からデータ用リポジトリを読み書きする。
// ブラウザと Node（テスト用）の両方で動く。

const API = "https://api.github.com";

export class GitHubError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function base64ToUtf8(b64) {
  const bin = atob(b64.replace(/\s/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export function bytesToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** GitHub 側の一時的な不具合（500 番台）か。 */
export function isServerError(e) {
  return e instanceof GitHubError && e.status >= 500 && e.status < 600;
}

export class GitHub {
  constructor(token, owner, repo) {
    this.token = token;
    this.owner = owner;
    this.repo = repo;
    this.branch = "main";
  }

  async request(method, path, body) {
    // 読むだけの要求は、GitHub 側の一時的な不具合なら少し待ってやり直す。
    // 書き込みは結果を確かめてからでないとやり直せないので、writeFile・deleteFile で扱う。
    const readOnly = method === "GET" || path === "/graphql";
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.requestOnce(method, path, body);
      } catch (e) {
        if (!readOnly || !isServerError(e) || attempt >= 2) throw e;
        await sleep(700 * (attempt + 1));
      }
    }
  }

  async requestOnce(method, path, body) {
    const res = await fetch(path.startsWith("http") ? path : API + path, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
    });
    if (res.status === 204) return null;
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new GitHubError(res.status, data?.message || res.statusText || "");
    return data;
  }

  user() {
    return this.request("GET", "/user");
  }

  /** リポジトリの情報。書き込み権限は permissions.push で分かる。 */
  async repoInfo() {
    const info = await this.request("GET", `/repos/${this.owner}/${this.repo}`);
    this.branch = info.default_branch;
    return info;
  }

  /** フォルダ内の JSON ファイルをすべて読む。[{name, sha, data}] を返す。 */
  async listJson(dir) {
    try {
      return await this.listJsonGraphQL(dir);
    } catch (e) {
      if (e instanceof GitHubError && e.status === 401) throw e;
      return this.listJsonRest(dir);
    }
  }

  async listJsonGraphQL(dir) {
    const query = `query($owner: String!, $name: String!, $expr: String!) {
      repository(owner: $owner, name: $name) {
        object(expression: $expr) { ... on Tree { entries { name type object { ... on Blob { oid text } } } } }
      }
    }`;
    const res = await this.request("POST", "/graphql", {
      query,
      variables: { owner: this.owner, name: this.repo, expr: `${this.branch}:${dir}` },
    });
    if (res.errors?.length) throw new GitHubError(500, res.errors[0].message);
    const tree = res.data?.repository?.object;
    if (!tree) return [];
    const out = [];
    for (const e of tree.entries) {
      if (e.type !== "blob" || !e.name.endsWith(".json")) continue;
      if (e.object.text == null) throw new GitHubError(500, `${e.name} を読めませんでした`);
      out.push({ name: e.name, sha: e.object.oid, data: JSON.parse(e.object.text) });
    }
    return out;
  }

  async listJsonRest(dir) {
    let items;
    try {
      items = await this.request("GET", `/repos/${this.owner}/${this.repo}/contents/${dir}?ref=${this.branch}`);
    } catch (e) {
      if (e.status === 404) return [];
      throw e;
    }
    const files = items.filter((i) => i.type === "file" && i.name.endsWith(".json"));
    return Promise.all(
      files.map(async (f) => {
        const { data, sha } = await this.readJson(`${dir}/${f.name}`);
        return { name: f.name, sha, data };
      }),
    );
  }

  async readJson(path) {
    const f = await this.request("GET", `/repos/${this.owner}/${this.repo}/contents/${path}?ref=${this.branch}`);
    return { data: JSON.parse(base64ToUtf8(f.content)), sha: f.sha };
  }

  /** JSON を書き込む。新規なら sha なし、更新なら読んだときの sha を渡す。新しい sha を返す。 */
  async writeJson(path, data, sha, message) {
    return this.writeFile(path, utf8ToBase64(JSON.stringify(data, null, 2) + "\n"), sha, message);
  }

  /** ファイルの今の sha と中身（base64）。なければ null。 */
  async fileState(path) {
    try {
      const f = await this.request("GET", `/repos/${this.owner}/${this.repo}/contents/${path}?ref=${this.branch}`);
      return { sha: f.sha, content: (f.content ?? "").replace(/\s/g, "") };
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) return null;
      throw e;
    }
  }

  async writeFile(path, base64, sha, message) {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await this.requestOnce("PUT", `/repos/${this.owner}/${this.repo}/contents/${path}`, {
          message,
          content: base64,
          branch: this.branch,
          ...(sha ? { sha } : {}),
        });
        return res.content.sha;
      } catch (e) {
        if (!isServerError(e) || attempt >= 2) throw e;
        // 500 番台でも、書き込み自体は済んでいることがある。今の状態を見て決める。
        await sleep(1000 * (attempt + 1));
        const now = await this.fileState(path);
        if (now && now.content === base64) return now.sha; // 書き込めていた
        if ((now?.sha ?? null) !== (sha ?? null)) {
          throw new GitHubError(409, "保存の途中で、ほかの変更と重なりました");
        }
        // 書き込まれていない。そのままやり直す。
      }
    }
  }

  async deleteFile(path, sha, message) {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.requestOnce("DELETE", `/repos/${this.owner}/${this.repo}/contents/${path}`, { message, sha, branch: this.branch });
        return;
      } catch (e) {
        if (!isServerError(e) || attempt >= 2) throw e;
        await sleep(1000 * (attempt + 1));
        const now = await this.fileState(path);
        if (!now) return; // 消せていた
        if (now.sha !== sha) throw new GitHubError(409, "削除の途中で、ほかの変更と重なりました");
      }
    }
  }
}
