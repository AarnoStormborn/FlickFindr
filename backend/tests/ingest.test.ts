import { describe, expect, it } from "vitest";
import { languageCode, releaseYear } from "../src/services/ingest.js";

describe("releaseYear", () => {
  it("reads the year from a TMDB release_date", () => {
    expect(releaseYear("2026-03-14")).toBe(2026);
    expect(releaseYear(" 1994-09-23 ")).toBe(1994);
  });

  it("returns null for the empty and malformed dates TMDB sometimes sends", () => {
    expect(releaseYear("")).toBeNull();
    expect(releaseYear(null)).toBeNull();
    expect(releaseYear(undefined)).toBeNull();
    expect(releaseYear("2026")).toBeNull();
    expect(releaseYear("March 2026")).toBeNull();
  });

  it("rejects years the search schema would later refuse", () => {
    expect(releaseYear("0000-01-01")).toBeNull();
    expect(releaseYear("1700-01-01")).toBeNull();
    expect(releaseYear("2200-01-01")).toBeNull();
  });
});

describe("languageCode", () => {
  it("lowercases and trims TMDB codes", () => {
    expect(languageCode("EN")).toBe("en");
    expect(languageCode(" ko ")).toBe("ko");
    expect(languageCode("cn")).toBe("cn");
  });

  it("returns null when there is no usable code", () => {
    expect(languageCode(null)).toBeNull();
    expect(languageCode("")).toBeNull();
    expect(languageCode("english")).toBeNull();
    expect(languageCode("e")).toBeNull();
  });
});
