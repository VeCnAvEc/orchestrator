import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DecryptionError, maskSecret, SecretBox } from "../src/common/secret-box";
import { makeRedactor, redactDeep } from "../src/common/redact";

const key = () => randomBytes(32).toString("base64");

describe("SecretBox (AES-256-GCM at rest)", () => {
  it("round-trips a secret and never stores it in the clear", () => {
    const box = SecretBox.fromEnv({ CREDENTIALS_KEY: key() })!;
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz1234";
    const sealed = box.seal(secret);

    expect(JSON.stringify(sealed)).not.toContain(secret);
    expect(box.open(sealed)).toBe(secret);
  });

  it("produces a different ciphertext every time (fresh IV)", () => {
    const box = SecretBox.fromEnv({ CREDENTIALS_KEY: key() })!;
    const a = box.seal("same value");
    const b = box.seal("same value");
    expect(a.ciphertext).not.toBe(b.ciphertext);
    expect(box.open(a)).toBe(box.open(b));
  });

  it("refuses a wrong key and tampered ciphertext", () => {
    const box = SecretBox.fromEnv({ CREDENTIALS_KEY: key() })!;
    const other = SecretBox.fromEnv({ CREDENTIALS_KEY: key() })!;
    const sealed = box.seal("top secret");

    expect(() => other.open(sealed)).toThrow(DecryptionError);
    const tampered = { ...sealed, ciphertext: Buffer.from("nonsense").toString("base64") };
    expect(() => box.open(tampered)).toThrow(DecryptionError);
  });

  it("is disabled (not downgraded) when no master key is configured", () => {
    expect(SecretBox.fromEnv({})).toBeNull();
    expect(() => SecretBox.fromEnv({ CREDENTIALS_KEY: "too-short" })).toThrow(/32 bytes/);
  });

  it("masks values for display without leaking short ones", () => {
    expect(maskSecret("ghp_abcdefghijklmnop")).toBe("ghp••••mnop");
    expect(maskSecret("short")).toBe("••••");
  });
});

describe("redaction", () => {
  const token = "ghp_abcdefghijklmnopqrstuvwxyz1234";

  it("hides a granted value, including its encoded variants", () => {
    const redact = makeRedactor([{ name: "GITHUB_TOKEN", value: token }]);
    expect(redact(`curl -H "Authorization: token ${token}" https://api.github.com`)).toContain(
      "[redacted:GITHUB_TOKEN]",
    );
    expect(redact(`{"token":"${token}"}`)).not.toContain(token);
    expect(redact(`base64: ${Buffer.from(token).toString("base64").replace(/=+$/, "")}`)).toContain("[redacted");
  });

  it("hides token-shaped strings the orchestrator never stored", () => {
    const redact = makeRedactor();
    expect(redact("found ghp_ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ in the log")).toBe(
      "found [redacted:github-token] in the log",
    );
    expect(redact("key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAA")).toContain("[redacted:anthropic-key]");
    expect(redact("git clone https://user:pass1234@github.com/x/y.git")).toBe(
      "git clone https://[redacted:credentials]@github.com/x/y.git",
    );
  });

  it("hides a private key body", () => {
    const pem = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk=\n-----END OPENSSH PRIVATE KEY-----";
    expect(makeRedactor()(`leaked:\n${pem}`)).toBe("leaked:\n[redacted:private-key]");
  });

  it("leaves ordinary text alone", () => {
    const redact = makeRedactor([{ name: "T", value: "supersecretvalue" }]);
    const text = "npm test failed: expected 3 tests, got 2";
    expect(redact(text)).toBe(text);
  });

  it("walks nested payloads (a transcript event)", () => {
    const redact = makeRedactor([{ name: "DEPLOY_KEY", value: "hunter2hunter2" }]);
    const event = {
      type: "assistant",
      message: { content: [{ type: "text", text: "using hunter2hunter2 now" }] },
      nested: { list: ["hunter2hunter2", 42, null] },
    };
    const clean = redactDeep(event, redact);
    expect(JSON.stringify(clean)).not.toContain("hunter2hunter2");
    expect(clean.nested.list[1]).toBe(42);
    expect(clean.nested.list[2]).toBeNull();
  });
});
