/**
 * Can this phone record its own calls for the DesGro app to upload?
 *
 * Android doesn't let an app record both sides of a call, so it comes down to
 * the phone's own Phone app: whether it records every call by itself and leaves
 * the file where another app may read it. These verdicts are what is known from
 * documentation; only a test call on that model proves one.
 */
export type PhoneFacts = {
  platform: string;
  manufacturer: string | null;
  dialerPackage: string | null;
};

export type PhoneVerdict = "likely" | "test" | "no";

export const VERDICT_LABEL: Record<PhoneVerdict, string> = {
  likely: "Likely",
  test: "Needs a test",
  no: "No",
};

const GOOGLE_PHONE = "com.google.android.dialer";
const SAMSUNG_PHONE = "com.samsung.android.dialer";

/** Makers whose phones come with Google's Phone app. */
const GOOGLE_PHONE_MAKERS = ["google", "motorola", "nothing"];

const KNOWN_DIALERS: Record<string, string> = {
  [GOOGLE_PHONE]: "Phone by Google",
  [SAMSUNG_PHONE]: "Samsung Phone",
};

/** The Phone app as an admin should read it; an unknown one by its package name. */
export function dialerLabel(pkg: string | null): string | null {
  return pkg ? KNOWN_DIALERS[pkg] ?? pkg : null;
}

export function recordingVerdict(p: PhoneFacts): { verdict: PhoneVerdict; reason: string } {
  if (p.platform === "ios") {
    return { verdict: "no", reason: "iPhones can't record calls automatically. Use Voxbay calling." };
  }
  const maker = (p.manufacturer ?? "").trim().toLowerCase();

  if (p.dialerPackage === GOOGLE_PHONE) {
    return {
      verdict: "no",
      reason: "Uses Google's Phone app, which keeps recordings to itself. Another Phone app may work on some phones.",
    };
  }
  if (p.dialerPackage === SAMSUNG_PHONE) {
    return { verdict: "likely", reason: "Samsung's Phone app can record every call. Confirm with a test call." };
  }
  if (p.dialerPackage) {
    return { verdict: "test", reason: "Not Google's Phone app, so it may record every call. Try it on this phone." };
  }

  // Older app versions don't report the Phone app: go by the maker.
  if (maker === "samsung") {
    return { verdict: "likely", reason: "Samsung phones can usually record every call. Phone app not reported yet." };
  }
  if (GOOGLE_PHONE_MAKERS.includes(maker)) {
    return { verdict: "no", reason: "This brand normally uses Google's Phone app. Phone app not reported yet." };
  }
  return { verdict: "test", reason: "Depends on the Phone app, which this app version doesn't report yet." };
}

/** "Samsung SM-A546E", without repeating a maker the model already starts with. */
export function phoneName(p: { platform: string; manufacturer: string | null; model: string | null }): string {
  const maker = (p.manufacturer ?? "").trim();
  const model = (p.model ?? "").trim();
  const name = model.toLowerCase().startsWith(maker.toLowerCase()) ? model : `${maker} ${model}`.trim();
  if (!name) return maker || (p.platform === "ios" ? "iPhone" : "Android phone");
  return name.charAt(0).toUpperCase() + name.slice(1);
}
