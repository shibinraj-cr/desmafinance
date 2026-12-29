import { describe, it, expect } from "vitest";
import {
  extractWaDetails,
  matchQualificationLoose,
  qualificationPayload,
  type WaDetailsExtract,
  type WaField,
} from "@/lib/ig/extract";

const QUALS = [
  { id: "q_gnm", label: "GNM" },
  { id: "q_anm", label: "ANM" },
  { id: "q_bsc", label: "BSc Nursing" },
  { id: "q_pbsc", label: "Post BSc Nursing" },
  { id: "q_msc", label: "MSc Nursing" },
  { id: "q_other", label: "Others" },
];

const NOW = new Date("2026-12-22T06:00:00Z");

const NOTHING: WaDetailsExtract = {
  email: null,
  phone: null,
  phoneE164: null,
  typedName: null,
  qualificationId: null,
  dob: null,
  statedAge: null,
  under18: false,
  experience: null,
  questionOnly: false,
  correction: false,
};

type Case = {
  name: string;
  text: string | null;
  askedOrder?: WaField[];
  payload?: string;
  /** Every field not listed here must be its NOTHING value. */
  want: Partial<WaDetailsExtract>;
};

const STEP1: WaField[] = ["name", "qualification", "experience"];
const STEP2: WaField[] = ["email", "dob"];
const ALL5: WaField[] = ["name", "qualification", "email", "experience", "dob"];

const dob = (date: string, raw: string, reading: "day-first" | "month-first" | "iso" | "text" = "day-first") => ({
  dob: { date, raw, reading },
});
const exp = (years: number | null, text: string) => ({ experience: { years, text } });
const age = (years: number, raw: string) => ({ statedAge: { years, raw } });
const EMAIL = { email: "anjali@gmail.com" };

const CASES: Case[] = [
  {
    name: '"Iam" typed without a space is framing, not part of the name',
    text: "Iam Anjali from Kottayam, GNM",
    want: { typedName: "Anjali", qualificationId: "q_gnm" },
  },
  // ── reply shapes ──
  {
    name: "fully labelled five-field reply",
    text: "Name: Anjali Mary\nQualification: BSc Nursing\nExperience: 2 years\nEmail: anjali@gmail.com\nDOB: 12/03/1998",
    want: { typedName: "Anjali Mary", qualificationId: "q_bsc", ...exp(2, "2 years"), ...EMAIL, ...dob("1998-03-12", "12/03/1998") },
  },
  {
    name: "labelled with dashes, Mail id and D.O.B",
    text: "Name - Anjali\nQualification - GNM\nExp - 2.5 yrs\nMail id - anjali.r@gmail.com\nD.O.B - 12.3.1998",
    want: {
      typedName: "Anjali",
      qualificationId: "q_gnm",
      ...exp(2.5, "2.5 yrs"),
      email: "anjali.r@gmail.com",
      ...dob("1998-03-12", "12.3.1998"),
    },
  },
  {
    name: "our ask pasted back with its hints, filled in",
    text: "Full name: Riya\nQualification: BSc\nExperience (years, or Fresher): 3 years ICU, Dubai\nEmail ID: riya.k@yahoo.com\nDate of birth (DD/MM/YYYY): 15/08/1996",
    want: {
      typedName: "Riya",
      qualificationId: "q_bsc",
      ...exp(3, "3 years ICU, Dubai"),
      email: "riya.k@yahoo.com",
      ...dob("1996-08-15", "15/08/1996"),
    },
  },
  {
    name: "our ask pasted back blank gives nothing",
    text: "Full name:\nQualification:\nExperience (years, or Fresher):",
    want: {},
  },
  {
    name: "pasted back with only the name filled",
    text: "Full name: Riya\nQualification:\nExperience (years, or Fresher): ",
    want: { typedName: "Riya" },
  },
  {
    name: "numbered multi-line: bare values map by position, and no phone from the list numbers",
    text: "1. Anjali\n2. GNM\n3. anjali@gmail.com\n4. 2\n5. 12.03.1998",
    askedOrder: ALL5,
    want: { typedName: "Anjali", qualificationId: "q_gnm", ...EMAIL, ...exp(2, "2"), ...dob("1998-03-12", "12.03.1998") },
  },
  {
    name: "numbered one-line",
    text: "1. Riya 2. BSc 3. Fresher",
    want: { typedName: "Riya", qualificationId: "q_bsc", ...exp(0, "Fresher") },
  },
  {
    name: "numbered with dashes, a digit right after the dash",
    text: "1- Anjali\n2- GNM\n3- 2 yrs",
    want: { typedName: "Anjali", qualificationId: "q_gnm", ...exp(2, "2 yrs") },
  },
  {
    name: "keycap emoji ordinals",
    text: "1️⃣ Anjali\n2️⃣ GNM\n3️⃣ 2 years",
    want: { typedName: "Anjali", qualificationId: "q_gnm", ...exp(2, "2 years") },
  },
  {
    name: "numbered in her own order still reads by content",
    text: "1. GNM\n2. Anjali\n3. 2 years",
    askedOrder: STEP1,
    want: { typedName: "Anjali", qualificationId: "q_gnm", ...exp(2, "2 years") },
  },
  {
    name: "labelled one-line: the next label ends the name",
    text: "Name: Anjali Experience: 2 years",
    want: { typedName: "Anjali", ...exp(2, "2 years") },
  },
  {
    name: "labelled one-line with commas",
    text: "Name: Anu, Qualification: GNM, Experience: 1 yr 6 months, Email: anu@gmail.com, DOB: 05-04-1999",
    want: {
      typedName: "Anu",
      qualificationId: "q_gnm",
      ...exp(1.5, "1 yr 6 months"),
      email: "anu@gmail.com",
      ...dob("1999-04-05", "05-04-1999"),
    },
  },
  {
    name: "comma list with fresher",
    text: "Anjali, GNM, fresher",
    want: { typedName: "Anjali", qualificationId: "q_gnm", ...exp(0, "fresher") },
  },
  {
    name: "a qualification alone marks a details message",
    text: "Anjali, GNM, 2 years",
    want: { typedName: "Anjali", qualificationId: "q_gnm", ...exp(2, "2 years") },
  },
  {
    name: "digits before the name do not stop the search",
    text: "GNM, 2 yr, 12/3/98, anjali",
    want: { typedName: "Anjali", qualificationId: "q_gnm", ...exp(2, "2 yr"), ...dob("1998-03-12", "12/3/98") },
  },
  {
    name: "lowercase name, 2.5 yrs, 5/4/99",
    text: "riya, 2.5 yrs, 5/4/99",
    want: { typedName: "Riya", ...exp(2.5, "2.5 yrs"), ...dob("1999-04-05", "5/4/99") },
  },
  {
    name: "full name in capitals",
    text: "Full name : ANJALI MARY JOSEPH",
    want: { typedName: "Anjali Mary Joseph" },
  },
  {
    name: "sentences",
    text: "Hi sir, I am Anjali. I completed GNM in 2019 and have 2 years experience in ICU.",
    want: {
      typedName: "Anjali",
      qualificationId: "q_gnm",
      ...exp(2, "I completed GNM in 2019 and have 2 years experience in ICU"),
    },
  },
  {
    name: "my name is … and …",
    text: "My name is Anjali and I am a GNM nurse with 3 years experience in ICU",
    want: { typedName: "Anjali", qualificationId: "q_gnm", ...exp(3, "I am a GNM nurse with 3 years experience in ICU") },
  },
  {
    name: "father's name is not hers",
    text: "Father's name: Joseph\nName: Riya",
    want: { typedName: "Riya" },
  },
  {
    name: "one item per line, unnumbered",
    text: "Anjali Mary\nBSc nursing\nFresher\nanjali@gmail.com\n12/03/1998",
    want: { typedName: "Anjali Mary", qualificationId: "q_bsc", ...exp(0, "Fresher"), ...EMAIL, ...dob("1998-03-12", "12/03/1998") },
  },
  {
    name: "a second phone in a details list",
    text: "Anjali\n9876543210\nGNM",
    want: { typedName: "Anjali", qualificationId: "q_gnm", phone: "9876543210", phoneE164: "+919876543210" },
  },
  {
    name: "a labelled alternate number",
    text: "Alternate number: 9123456789",
    want: { phone: "9123456789", phoneE164: "+919123456789" },
  },

  // ── experience ──
  { name: "1 yr 6 months", text: "GNM, 1 yr 6 months", want: { qualificationId: "q_gnm", ...exp(1.5, "1 yr 6 months") } },
  { name: "18 months", text: "GNM, 18 months", want: { qualificationId: "q_gnm", ...exp(1.5, "18 months") } },
  { name: "6 months ICU", text: "GNM, 6 months ICU", want: { qualificationId: "q_gnm", ...exp(0.5, "6 months ICU") } },
  { name: "2+ years", text: "GNM, 2+ years", want: { qualificationId: "q_gnm", ...exp(2, "2+ years") } },
  { name: "1-2 years is the lower bound", text: "GNM, 1-2 years", want: { qualificationId: "q_gnm", ...exp(1, "1-2 years") } },
  { name: "2 varsham", text: "GNM, 2 varsham", want: { qualificationId: "q_gnm", ...exp(2, "2 varsham") } },
  { name: "6 maasam", text: "GNM, 6 maasam", want: { qualificationId: "q_gnm", ...exp(0.5, "6 maasam") } },
  { name: "no experience", text: "GNM, no experience", want: { qualificationId: "q_gnm", ...exp(0, "no experience") } },
  {
    name: "no work experience",
    text: "GNM, no work experience",
    want: { qualificationId: "q_gnm", ...exp(0, "no work experience") },
  },
  { name: "zero exp", text: "GNM, zero exp", want: { qualificationId: "q_gnm", ...exp(0, "zero exp") } },
  { name: "labelled nil", text: "Experience: nil", want: exp(0, "nil") },
  { name: "labelled no", text: "Experience: no", want: exp(0, "no") },
  { name: "labelled none", text: "Experience: none", want: exp(0, "none") },
  { name: "labelled 0", text: "Exp - 0", want: exp(0, "0") },
  { name: "unlabelled nil is not experience", text: "GNM, nil", want: { qualificationId: "q_gnm" } },
  {
    name: "ward and country kept in her words",
    text: "Anjali, GNM, 2 yrs ICU, Saudi",
    want: { typedName: "Anjali", qualificationId: "q_gnm", ...exp(2, "2 yrs ICU, Saudi") },
  },
  {
    name: "course length is not experience",
    text: "Anjali, BSc Nursing 4 years",
    want: { typedName: "Anjali", qualificationId: "q_bsc" },
  },
  { name: "a gap is not experience", text: "Anjali, GNM, 2 years gap", want: { typedName: "Anjali", qualificationId: "q_gnm" } },
  { name: "a bond is not experience", text: "GNM, 2 years bond", want: { qualificationId: "q_gnm" } },
  {
    name: "a year range keeps only her words",
    text: "Anjali, GNM, 2019 to 2022 at Lisie",
    want: { typedName: "Anjali", qualificationId: "q_gnm", ...exp(null, "2019 to 2022 at Lisie") },
  },
  {
    name: "several stints and no total",
    text: "Mary, GNM, 1 year ICU, 2 years ward",
    want: { typedName: "Mary", qualificationId: "q_gnm", ...exp(null, "1 year ICU, 2 years ward") },
  },
  {
    name: "several stints with a total",
    text: "GNM, 1 year ICU, 2 years ward, total 3 years",
    want: { qualificationId: "q_gnm", ...exp(3, "1 year ICU, 2 years ward, total 3 years") },
  },
  {
    name: "26 years with no experience word is probably her age — neither is kept",
    text: "Anjali, GNM, 26 years",
    want: { typedName: "Anjali", qualificationId: "q_gnm" },
  },
  { name: "labelled over 40 years", text: "Experience: 45 years", want: {} },
  {
    name: "labelled several stints",
    text: "Experience: 1 yr in Aster, 2 yrs in Saudi",
    want: exp(null, "1 yr in Aster, 2 yrs in Saudi"),
  },
  { name: "a lone duration with nothing else to go on", text: "Anjali, 2 years", want: {} },
  {
    name: "experience beside an age",
    text: "Anjali, GNM, 2 years exp, 26 yrs old",
    want: { typedName: "Anjali", qualificationId: "q_gnm", ...exp(2, "2 years exp"), ...age(26, "26 yrs old") },
  },
  {
    name: "an unknown label's value is not her name",
    text: "Place: Kochi, GNM, 2 years",
    want: { qualificationId: "q_gnm", ...exp(2, "2 years") },
  },

  // ── stated age ──
  { name: "age 26", text: "age 26", want: age(26, "age 26") },
  { name: "Age: 26", text: "Age: 26", want: age(26, "26") },
  { name: "my age is 27", text: "my age is 27", want: age(27, "27") },
  { name: "I am 26 years old", text: "I am 26 years old", want: age(26, "I am 26 years old") },
  { name: "26 yrs old", text: "26 yrs old", want: age(26, "26 yrs old") },
  { name: "26 vayassu", text: "26 vayassu", want: age(26, "26 vayassu") },
  { name: "a bare 'I am 26' on its own is nothing", text: "I am 26", want: {} },
  {
    name: "'I am 26' in a details message that answers a dob ask",
    text: "anjali@gmail.com\nI am 26",
    askedOrder: STEP2,
    want: { ...EMAIL, ...age(26, "I am 26") },
  },
  {
    name: "'I am 26' when no dob was asked",
    text: "Anjali, GNM, I am 26",
    want: { typedName: "Anjali", qualificationId: "q_gnm" },
  },
  {
    name: "a bare 26 on the dob line of a numbered reply",
    text: "1. anjali@gmail.com\n2. 26",
    askedOrder: STEP2,
    want: { ...EMAIL, ...age(26, "26") },
  },
  { name: "a stated age under 18", text: "Age: 16", want: { under18: true } },
  { name: "I am 16 years old", text: "I am 16 years old", want: { under18: true } },

  // ── date of birth ──
  { name: "DOB 12-03-1998", text: "DOB: 12-03-1998", want: dob("1998-03-12", "12-03-1998") },
  { name: "DOB 12.03.1998", text: "DOB: 12.03.1998", want: dob("1998-03-12", "12.03.1998") },
  { name: "DOB 12 03 1998", text: "DOB: 12 03 1998", want: dob("1998-03-12", "12 03 1998") },
  { name: "DOB ISO", text: "DOB: 1998-03-12", want: dob("1998-03-12", "1998-03-12", "iso") },
  { name: "DOB 12 Mar 1998", text: "DOB: 12 Mar 1998", want: dob("1998-03-12", "12 Mar 1998", "text") },
  { name: "DOB 12th of March 98", text: "DOB: 12th of March 98", want: dob("1998-03-12", "12th of March 98", "text") },
  { name: "DOB 12-Mar-98", text: "DOB: 12-Mar-98", want: dob("1998-03-12", "12-Mar-98", "text") },
  { name: "DOB March 12th, 1998", text: "DOB: March 12th, 1998", want: dob("1998-03-12", "March 12th, 1998", "text") },
  { name: "DOB 5 Sept 1997", text: "DOB 5 Sept 1997", want: dob("1997-09-05", "5 Sept 1997", "text") },
  { name: "a lone unlabelled date", text: "12/03/1998", want: dob("1998-03-12", "12/03/1998") },
  { name: "ISO with slashes", text: "1998/03/12", want: dob("1998-03-12", "1998/03/12", "iso") },
  { name: "03/25/1998 can only be month-first", text: "03/25/1998", want: dob("1998-03-25", "03/25/1998", "month-first") },
  { name: "31/02/1998 is no day", text: "31/02/1998", want: {} },
  { name: "29/02 in a non-leap year", text: "29/02/1999", want: {} },
  { name: "29/02 in a leap year", text: "DOB: 29/02/2000", want: dob("2000-02-29", "29/02/2000") },
  { name: "12-03-10 reads 1910 and is rejected", text: "12-03-10", want: {} },
  { name: "two-digit 05 reads 2005", text: "DOB: 12/03/05", want: dob("2005-03-12", "12/03/05") },
  { name: "DOB 12/03/2015 is under 18", text: "DOB 12/03/2015", want: { under18: true } },
  { name: "joined on … is not a birth date", text: "joined Aster on 01/06/2008", want: {} },
  { name: "bare 12031998 unlabelled is nothing (and no phone)", text: "12031998", want: {} },
  { name: "bare 12031998 labelled", text: "DOB: 12031998", want: dob("1998-03-12", "12031998") },
  { name: "a year alone is nothing", text: "passed out 2019, born 1998", want: {} },
  {
    name: "a date then a phone: both, and the date is not part of the number",
    text: "12/03/1998 9876543210",
    want: { ...dob("1998-03-12", "12/03/1998"), phone: "9876543210", phoneE164: "+919876543210" },
  },
  {
    name: "list numbers next to a date are not a phone",
    text: "4. 2\n5. 12.03.1998",
    want: dob("1998-03-12", "12.03.1998"),
  },
  {
    name: "two unlabelled dates: neither is taken",
    text: "Anjali, GNM, 12/03/1998, joined 01/06/2019",
    want: { typedName: "Anjali", qualificationId: "q_gnm" },
  },
  {
    name: "a labelled dob beats another date",
    text: "Name: Anjali\nDOB: 12/03/1998\nPassport expiry: 10/10/2030",
    want: { typedName: "Anjali", ...dob("1998-03-12", "12/03/1998") },
  },
  { name: "a date inside a question", text: "Can I apply if my DOB is 12/03/1998?", want: { questionOnly: true } },

  // ── questions ──
  { name: "fees question", text: "What are the fees for GNM?", want: { questionOnly: true } },
  { name: "experience question", text: "Is 2 years experience enough for Germany?", want: { questionOnly: true } },
  { name: "Manglish question", text: "GNM nu fees ethra aanu", want: { questionOnly: true } },
  {
    name: "a question still gives its email",
    text: "Hi, what are the fees for GNM? anjali@gmail.com",
    want: EMAIL,
  },
  {
    name: "details then a question",
    text: "Name: Anjali\nIs 2 years experience enough?",
    want: { typedName: "Anjali" },
  },
  {
    name: "a question as one item of a list",
    text: "Anjali, GNM, is 2 years enough",
    want: { typedName: "Anjali", qualificationId: "q_gnm" },
  },

  // ── corrections ──
  { name: "sorry + labelled dob", text: "Sorry, DOB is 13/03/1998", want: { correction: true, ...dob("1998-03-13", "13/03/1998") } },
  { name: "not X, Y", text: "not 1998, 1999", want: { correction: true } },
  { name: "'not interested' is not a correction", text: "Not interested", want: {} },

  // ── names that are not names ──
  { name: "Kerala is not a name", text: "Kerala, anjali@gmail.com", want: EMAIL },
  { name: "GNM, fresher (IG regression)", text: "GNM, fresher", want: { qualificationId: "q_gnm", ...exp(0, "fresher") } },
  { name: "UK, GNM (IG regression)", text: "UK, GNM", want: { qualificationId: "q_gnm" } },
  { name: "Kerala, GNM", text: "Kerala, GNM", want: { qualificationId: "q_gnm" } },
  { name: "a bare first message never yields a name", text: "Anjali", want: {} },
  { name: "a labelled name stands alone", text: "Name: Anjali", want: { typedName: "Anjali" } },
  { name: "Hi", text: "Hi", want: {} },
  { name: "ok", text: "ok", want: {} },
  { name: "empty", text: "", want: {} },
  { name: "null", text: null, want: {} },

  // ── qualification ──
  { name: "bare Post BSc", text: "Post BSc", want: { qualificationId: "q_pbsc" } },
  { name: "PBBSc", text: "PBBSc, Anu", want: { typedName: "Anu", qualificationId: "q_pbsc" } },
  { name: "bare MSc", text: "MSc", want: { qualificationId: "q_msc" } },
  { name: "bare B.Sc", text: "B.Sc, Riya", want: { typedName: "Riya", qualificationId: "q_bsc" } },
  { name: "no qualification read inside an email", text: "gnm_anjali@gmail.com", want: { email: "gnm_anjali@gmail.com" } },
  { name: "a tapped button beats the text", text: "GNM", payload: qualificationPayload("q_bsc"), want: { qualificationId: "q_bsc" } },
];

describe("extractWaDetails", () => {
  it("has a wide table", () => {
    expect(CASES.length).toBeGreaterThanOrEqual(44);
  });

  it.each(CASES)("$name", (c) => {
    const got = extractWaDetails({ text: c.text, quickReplyPayload: c.payload }, QUALS, { now: NOW, askedOrder: c.askedOrder });
    expect(got).toEqual({ ...NOTHING, ...c.want });
  });

  it("reads a two-digit year by the person's age at ctx.now", () => {
    // In 2030, "12/03/10" is a 20-year-old.
    const got = extractWaDetails({ text: "DOB: 12/03/10" }, QUALS, { now: new Date("2030-06-01T00:00:00Z") });
    expect(got.dob).toEqual({ date: "2010-03-12", raw: "12/03/10", reading: "day-first" });
  });
});

describe("matchQualificationLoose", () => {
  it("never guesses between two options that start with the same word", () => {
    const two = [
      { id: "q_bsc", label: "BSc Nursing" },
      { id: "q_mlt", label: "BSc MLT" },
    ];
    expect(matchQualificationLoose("BSc", two)).toBeNull();
    expect(matchQualificationLoose("BSc", QUALS)?.id).toBe("q_bsc");
  });
  it("a Post BSc never falls back to BSc", () => {
    expect(matchQualificationLoose("Post BSc", [{ id: "q_bsc", label: "BSc Nursing" }])).toBeNull();
  });
  it("still prefers a full label", () => {
    expect(matchQualificationLoose("Post BSc Nursing", QUALS)?.id).toBe("q_pbsc");
    expect(matchQualificationLoose("others", QUALS)).toBeNull();
  });
});
