// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from "vitest";
import { openLtzfSecret, sealLtzfSecret } from "@/lib/payments/ltzf-credential";

const deployment = vi.hoisted(() => vi.fn());
vi.mock("@/lib/config/env.schema", () => ({ getEnvConfig: deployment }));

describe("merchant signing key storage", () => {
  beforeEach(() => deployment.mockReturnValue({ ADMIN_TOKEN: "test-install-key" }));

  it("uses fresh ciphertext and binds each saved key to its merchant", () => {
    const sealed = sealLtzfSecret("merchant-a", "test-signing-key");
    expect(sealed).not.toContain("test-signing-key");
    expect(sealLtzfSecret("merchant-a", "test-signing-key")).not.toBe(sealed);
    expect(openLtzfSecret("merchant-a", sealed)).toBe("test-signing-key");
    expect(() => openLtzfSecret("merchant-b", sealed)).toThrow("storage_key_unavailable");
    expect(() => openLtzfSecret("merchant-a", "v1.invalid")).toThrow("storage_key_unavailable");
    expect(() => openLtzfSecret("merchant-a", "unsupported")).toThrow("storage_key_unavailable");
  });

  it("reads existing keys after a higher priority deployment secret is added", () => {
    const initial = { DSN: "postgres://account:database-test-password@localhost/test" };
    deployment.mockReturnValue(initial);
    const first = sealLtzfSecret("merchant", "old-test-key");
    deployment.mockReturnValue({ ...initial, CSRF_SECRET: "new-csrf-test-secret" });
    expect(openLtzfSecret("merchant", first)).toBe("old-test-key");
    const second = sealLtzfSecret("merchant", "new-test-key");
    deployment.mockReturnValue(initial);
    expect(() => openLtzfSecret("merchant", second)).toThrow("storage_key_unavailable");
  });

  it("rejects writing a signing key when there is no deployment key", () => {
    deployment.mockReturnValue({ DSN: "postgres://localhost/test" });
    expect(() => sealLtzfSecret("merchant", "test-key")).toThrow("storage_key_unavailable");
  });
});
