import { describe, expect, it } from "vitest";
import { dialerLabel, phoneName, recordingVerdict } from "@/lib/phone-check";

const verdict = (platform: string, manufacturer: string | null, dialerPackage: string | null = null) =>
  recordingVerdict({ platform, manufacturer, dialerPackage }).verdict;

describe("recordingVerdict", () => {
  it("goes by the Phone app when the app reports it, whatever the maker", () => {
    expect(verdict("android", "samsung", "com.samsung.android.dialer")).toBe("likely");
    expect(verdict("android", "samsung", "com.google.android.dialer")).toBe("no");
    expect(verdict("android", "OPPO", "com.google.android.dialer")).toBe("no");
    expect(verdict("android", "motorola", "com.example.dialer")).toBe("test");
  });

  it("falls back to the maker on older app versions", () => {
    expect(verdict("android", "Samsung")).toBe("likely");
    expect(verdict("android", "Google")).toBe("no");
    expect(verdict("android", "Xiaomi")).toBe("test");
    expect(verdict("android", null)).toBe("test");
  });

  it("never says an iPhone can", () => {
    expect(verdict("ios", "Apple")).toBe("no");
  });
});

describe("labels", () => {
  it("names the phone once", () => {
    expect(phoneName({ platform: "android", manufacturer: "samsung", model: "SM-A546E" })).toBe("Samsung SM-A546E");
    expect(phoneName({ platform: "android", manufacturer: "vivo", model: "vivo 1920" })).toBe("Vivo 1920");
    expect(phoneName({ platform: "ios", manufacturer: null, model: null })).toBe("iPhone");
  });

  it("shows an unknown Phone app by its package", () => {
    expect(dialerLabel("com.google.android.dialer")).toBe("Phone by Google");
    expect(dialerLabel("com.example.dialer")).toBe("com.example.dialer");
    expect(dialerLabel(null)).toBeNull();
  });
});
