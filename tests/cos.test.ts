import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildCOSQuery,
  parseImageParams,
  validatePathname,
} from "#polyfills/cos.ts";

describe("validatePathname", () => {
  it("accepts valid image paths including SVG and encoded unicode", () => {
    assert.deepEqual(validatePathname("/a/b/photo.jpg"), {
      ok: true,
      decodedPathname: "/a/b/photo.jpg",
      ext: "jpg",
    });
    assert.deepEqual(validatePathname("/icons/logo.SVG"), {
      ok: true,
      decodedPathname: "/icons/logo.SVG",
      ext: "svg",
    });
    assert.deepEqual(validatePathname("/%E4%B8%AD%E6%96%87/pic.png"), {
      ok: true,
      decodedPathname: "/中文/pic.png",
      ext: "png",
    });
  });

  it("rejects directories, traversal, control chars, and non-image files", () => {
    const invalidPaths = [
      "/",
      "/folder",
      "/a/b/",
      "/a/../secret.jpg",
      "/a/%2e%2e/secret.jpg",
      "/a/./photo.jpg",
      "/a/b.env",
      "/a/b.html",
      "/a/b.json",
      "/a/.jpg",
      "/a/b.",
      "/a/b%00.jpg",
      "/a/b\\c.jpg",
      "/a/%E0%A4%A.jpg",
    ];
    for (const p of invalidPaths) {
      assert.equal(validatePathname(p).ok, false, `Expected '${p}' to fail`);
    }
  });
});

describe("parseImageParams", () => {
  it("accepts valid params when paid features are enabled", () => {
    const res = parseImageParams(
      new URLSearchParams("w=300&h=200&q=auto&f=avif&dependOn=width"),
      { defaultFormat: null, allowPaidFeatures: true },
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.deepEqual(res.params, {
        width: "300",
        height: "200",
        quality: "auto",
        format: "avif",
        dependOn: "width",
      });
    }
  });

  it("allows q=0..100 and applies defaults", () => {
    const q0 = parseImageParams(new URLSearchParams("q=0"), {
      defaultFormat: "jpg",
      defaultQuality: "85",
      allowPaidFeatures: false,
    });
    assert.equal(q0.ok, true);
    if (q0.ok) {
      assert.equal(q0.params.quality, "0");
      assert.equal(q0.params.format, "jpg");
    }

    const defaults = parseImageParams(new URLSearchParams(""), {
      defaultFormat: "webp",
      defaultQuality: "85",
      allowPaidFeatures: false,
    });
    assert.equal(defaults.ok, true);
    if (defaults.ok) {
      assert.equal(defaults.params.quality, "85");
      assert.equal(defaults.params.format, "webp");
    }
  });

  it("blocks paid features when ALLOW_PAID_FEATURES is false", () => {
    assert.equal(
      parseImageParams(new URLSearchParams("q=auto"), {
        defaultFormat: null,
        allowPaidFeatures: false,
      }).ok,
      false,
    );
    assert.equal(
      parseImageParams(new URLSearchParams("f=avif"), {
        defaultFormat: null,
        allowPaidFeatures: false,
      }).ok,
      false,
    );
    assert.equal(
      parseImageParams(new URLSearchParams("f=webp&q=80"), {
        defaultFormat: null,
        allowPaidFeatures: false,
      }).ok,
      true,
    );
  });

  it("rejects injection payloads and out-of-range values", () => {
    const invalidQueries = [
      "f=webp|imageSlim",
      "w=100|watermark/1",
      "w=0",
      "w=10001",
      "h=-10",
      "q=101",
      "q=00",
      "dependOn=other",
      "w=",
      "f=svg",
    ];
    for (const q of invalidQueries) {
      assert.equal(
        parseImageParams(new URLSearchParams(q), {
          defaultFormat: null,
          allowPaidFeatures: true,
        }).ok,
        false,
        `Expected '${q}' to be rejected`,
      );
    }
  });
});

describe("buildCOSQuery", () => {
  it("builds combined imageMogr2 pipeline and matching queryRecord", () => {
    const { queryString, queryRecord } = buildCOSQuery({
      width: "300",
      height: "200",
      dependOn: "width",
      quality: "auto",
      format: "webp",
    });
    assert.equal(
      queryString,
      "imageMogr2/thumbnail/!300x200r/ignore-error/1|imageSlim|imageMogr2/format/webp/minisize/1/ignore-error/1",
    );
    assert.deepEqual(queryRecord, { [queryString]: "" });
  });

  it("returns empty query when no params are set", () => {
    const { queryString, queryRecord } = buildCOSQuery({
      width: null,
      height: null,
      dependOn: undefined,
      quality: null,
      format: null,
    });
    assert.equal(queryString, "");
    assert.deepEqual(queryRecord, {});
  });
});
