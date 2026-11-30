// SigV4 against vectors AWS publishes (the S3 presigned URL example and the SigV4 test suite's
// get-vanilla), never against our own output.
import { describe, expect, test } from "bun:test";
import {
  authorizationHeader,
  MAX_PRESIGN_TTL_S,
  presignQuery,
  verifyPresigned,
} from "../src/blob/sigv4";

// The S3 documentation's example credentials (published, not real).
const s3 = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
};

describe("sigv4 published vectors", () => {
  test("S3 docs presigned GET (examplebucket/test.txt, 24 h)", () => {
    const q = presignQuery({
      ...s3,
      method: "GET",
      host: "examplebucket.s3.amazonaws.com",
      path: "/test.txt",
      region: "us-east-1",
      expiresIn: 86400,
      maxTtl: 86400,
      now: new Date("2013-05-24T00:00:00Z"),
    });
    expect(q).toContain(
      "X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
    );
  });

  test("SigV4 test suite get-vanilla", () => {
    const auth = authorizationHeader({
      creds: {
        accessKeyId: "AKIDEXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      },
      method: "GET",
      path: "/",
      query: "",
      headers: { Host: "example.amazonaws.com", "X-Amz-Date": "20150830T123600Z" },
      payload: "",
      region: "us-east-1",
      service: "service",
      now: new Date("2015-08-30T12:36:00Z"),
    });
    expect(auth).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
    );
  });
});

describe("presign limits", () => {
  const base = {
    ...s3,
    method: "GET",
    host: "h.example",
    path: "/b/k",
    region: "auto",
    now: new Date("2026-01-01T00:00:00Z"),
  };
  test("a TTL over 10 minutes or under 1 second is refused", () => {
    expect(() => presignQuery({ ...base, expiresIn: MAX_PRESIGN_TTL_S + 1 })).toThrow();
    expect(() => presignQuery({ ...base, expiresIn: 0 })).toThrow();
    expect(() => presignQuery({ ...base, expiresIn: 600 })).not.toThrow();
  });
  const url = (q: string, path = "/b/k") => new URL(`https://h.example${path}?${q}`);
  const check = (u: URL, now: Date, method = "GET") =>
    verifyPresigned({ method, host: "h.example", url: u }, s3, { region: "auto", now });
  test("verifies, then refuses tampering, another object, another method and expiry", () => {
    const q = presignQuery({ ...base, expiresIn: 600 });
    expect(check(url(q), base.now).ok).toBe(true);
    expect(check(url(q, "/b/other"), base.now).ok).toBe(false);
    expect(check(url(q), base.now, "PUT").ok).toBe(false);
    expect(check(url(q.replace("X-Amz-Expires=600", "X-Amz-Expires=590")), base.now).ok).toBe(
      false,
    );
    expect(check(url(q.replace(/Signature=./, "Signature=0")), base.now).ok).toBe(false);
    expect(check(url(q), new Date(base.now.getTime() + 601_000))).toEqual({
      ok: false,
      reason: "expired",
    });
  });
  test("a URL minted with a long TTL is refused by the verifier", () => {
    const q = presignQuery({ ...base, expiresIn: 3600, maxTtl: 3600 });
    expect(check(url(q), base.now)).toEqual({ ok: false, reason: "ttl" });
  });
});
