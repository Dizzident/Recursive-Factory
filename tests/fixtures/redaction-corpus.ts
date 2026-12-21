/** Shared redaction corpus. All values are fake and generated-looking; none is a real credential. */
export interface SecretCase {
  name: string;
  input: string;
  /** Substrings that must not survive redaction. */
  mustNotContain: string[];
}

const A20 = "AbCdEfGhIjKlMnOpQrSt0123456789";

export const SECRET_CASES: SecretCase[] = [
  ...["ghp", "gho", "ghu", "ghs", "ghr"].map((prefix) => ({
    name: `github ${prefix}_ token`,
    input: `cloned with ${prefix}_${A20} today`,
    mustNotContain: [`${prefix}_${A20}`]
  })),
  { name: "github fine-grained pat", input: `use github_pat_11ABCDEFG0${A20}_zyxwvutsrqponm`, mustNotContain: [`11ABCDEFG0${A20}`] },
  { name: "anthropic api key", input: `key sk-ant-api03-${A20}-AAAA here`, mustNotContain: [A20] },
  { name: "anthropic oauth token", input: `sk-ant-oat01-${A20}-BBBB`, mustNotContain: [A20] },
  { name: "bearer header", input: "Authorization: Bearer abcdef1234567890xyz", mustNotContain: ["abcdef1234567890xyz"] },
  { name: "bare bearer", input: "sent Bearer abcdef1234567890xyz to server", mustNotContain: ["abcdef1234567890xyz"] },
  { name: "basic header", input: "Authorization: Basic dXNlcjpodW50ZXIyMTIz", mustNotContain: ["dXNlcjpodW50ZXIyMTIz"] },
  { name: "authorization json", input: `{"authorization":"Bearer abcdef1234567890xyz"}`, mustNotContain: ["abcdef1234567890xyz"] },
  { name: "aws access key", input: "aws id AKIAIOSFODNN7EXAMPLE used", mustNotContain: ["AKIAIOSFODNN7EXAMPLE"] },
  {
    name: "jwt",
    input: "token-ish eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r",
    mustNotContain: ["eyJhbGciOiJIUzI1NiJ9", "dBjftJeZ4CVPmB92K27uhbUJU1p1r"]
  },
  {
    name: "private key block",
    input: "before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAfakefakefake\nZm9vYmFyYmF6\n-----END RSA PRIVATE KEY-----\nafter",
    mustNotContain: ["MIIEowIBAAKCAQEAfakefakefake", "Zm9vYmFyYmF6"]
  },
  { name: "url with user:password", input: "fetch https://deploy:s3cr3tPw0rd@git.example.test/repo.git", mustNotContain: ["s3cr3tPw0rd"] },
  { name: "postgres url", input: "postgres://app:pgPassw0rd99@db.internal:5432/main", mustNotContain: ["pgPassw0rd99"] },
  { name: "mysql url", input: "mysql://root:myPassw0rd99@10.0.0.5/shop", mustNotContain: ["myPassw0rd99"] },
  { name: "mongodb+srv url", input: "mongodb+srv://user:mongoPassw0rd99@cluster0.example.test/db", mustNotContain: ["mongoPassw0rd99"] },
  { name: "redis url", input: "redis://default:redisPassw0rd99@cache.internal:6379", mustNotContain: ["redisPassw0rd99"] },
  { name: "redis url with token only", input: "redis://tok3nOnlyCredential99@cache.internal:6379", mustNotContain: ["tok3nOnlyCredential99"] },
  ...["token", "password", "secret", "authorization", "cookie", "api_key", "apikey", "API-KEY"].flatMap((key) => [
    { name: `${key}=value`, input: `config ${key}=Zq9xLm2Kd8Pw ok`, mustNotContain: ["Zq9xLm2Kd8Pw"] },
    { name: `"${key}": "value"`, input: `{"${key}": "Zq9xLm2Kd8Pw", "n": 1}`, mustNotContain: ["Zq9xLm2Kd8Pw"] }
  ]),
  { name: "prefixed key name", input: "GITHUB_TOKEN=Zq9xLm2Kd8Pw and db_password: Zq9xLm2Kd8Pw", mustNotContain: ["Zq9xLm2Kd8Pw"] },
  { name: "email address", input: "contact jane.doe+ops@example.test please", mustNotContain: ["jane.doe+ops@example.test"] }
];

/** Harmless strings that must pass through unchanged. */
export const BENIGN_CASES: Array<{ name: string; input: string }> = [
  { name: "plain words", input: "The deploy finished and all health checks passed." },
  { name: "commit sha", input: "commit 68da566c3b0a1f2d4e5a6b7c8d9e0f1a2b3c4d5e merged" },
  { name: "uuid", input: "session 3f2b8c1e-5d4a-4e7b-9c1d-0a1b2c3d4e5f started" },
  { name: "iso date", input: "at 2026-12-21T19:11:05.000Z the job ran" },
  { name: "url without credentials", input: "see https://example.test/path?q=1 for details" },
  { name: "word containing key", input: "keyboard monkey turkey key-value store" },
  { name: "ask-ant lookalike", input: "task-anthology sk-learn is a library" }
];
