/**
 * Cover letter written alongside each resume: the AI prompt, cleanup of its
 * answer, and a one-page DOCX in the selected resume style's font and margins.
 * The DOCX is turned into a PDF by /api/convert like the resume.
 */
import { Document, Paragraph, TextRun, sectionPageSizeDefaults } from "docx";

export const COVER_LETTER_STORAGE_KEY = "resume-tailor-cover-letter";

/** Prompt for the cover letter body (no header, greeting or sign-off: those are added in the DOCX). */
export function coverLetterPrompt(resume: string, company: string, role: string, jd: string): string {
  return [
    `Write the body of a cover letter from the candidate whose resume is below, applying for the ${role} role at ${company}.`,
    "",
    "Rules:",
    "- 3 or 4 short paragraphs, 250-350 words in total, first person (I, my).",
    "- Paragraph 1: the role and company by name, and one concrete reason the candidate fits.",
    "- Middle paragraph(s): 2-3 specific achievements or skills from the resume (with numbers where the resume has them) that match the job description's main requirements.",
    "- Last paragraph: short, confident close asking for a conversation.",
    "- Only use facts from the resume. Never invent employers, numbers, degrees or skills.",
    "- Plain, natural, professional language, like a real person wrote it. Do not use: leverage, passionate, spearheaded, delve, robust, seamless, cutting-edge, dynamic, synergy, \"I am excited to\", \"I am confident that\", \"proven track record\", \"I am writing to express\".",
    "- Output ONLY the paragraphs, separated by one blank line. No greeting (\"Dear ...\"), no sign-off, no name, no address, no date, no subject line, no markdown, no bullet points, no placeholders in brackets, no em-dashes.",
    "",
    "=== RESUME ===",
    resume.trim(),
    jd.trim() ? "\n=== JOB DESCRIPTION ===\n" + jd.trim() : "",
  ].join("\n");
}

/** Stock AI phrases the model sometimes uses despite the prompt -> plain wording. */
const PLAIN_WORDING: [RegExp, string][] = [
  [/\bI am (?:excited|thrilled|eager) to apply for\b/gi, "I am applying for"],
  [/\bI am (?:excited|thrilled|eager) to\b/gi, "I would like to"],
  [/\bI am writing to express my interest in\b/gi, "I am applying for"],
  [/\bI am confident that\b/gi, "I believe"],
  [/\bproven track record\b/gi, "track record"],
  [/\brobust\b/gi, "reliable"],
  [/\bseamlessly\b/gi, "smoothly"],
  [/\bseamless\b/gi, "smooth"],
  [/\bleveraging\b/gi, "using"],
  [/\bleveraged\b/gi, "used"],
  [/\bleverage\b/gi, "use"],
  [/\bspearheaded\b/gi, "led"],
  [/\bcutting-edge\b/gi, "modern"],
];

function plainWording(p: string): string {
  return PLAIN_WORDING.reduce((out, [re, to]) => out.replace(re, to), p);
}

/** "SMAYLLE COELHO MARIANO" -> "Smaylle Coelho Mariano" (for the signature). */
export function titleCaseName(name: string): string {
  return name.toLowerCase().replace(/(^|[\s'-])(\S)/g, (_m, s: string, c: string) => s + c.toUpperCase());
}

/** Model output -> clean body paragraphs (drops any greeting/sign-off it added anyway). */
export function coverLetterParagraphs(text: string): string[] {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s*—\s*/g, ", ")
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s*\n\s*/g, " ").replace(/^#+\s*/, "").trim())
    .filter(Boolean)
    .filter((p) => !/^(dear\b|to whom it may concern|hello\b|hi\b)/i.test(p))
    .filter((p) => !/^(sincerely|best regards|kind regards|regards|thank you|warm regards|yours)\b[^.]{0,40}$/i.test(p))
    .map(plainWording);
}

/** Name ("# NAME") and contact line (first text line after it) from the base resume. */
export function resumeHeader(md: string, fallbackName: string): { name: string; contact: string } {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const i = lines.findIndex((l) => /^#\s+/.test(l));
  const name =
    (i >= 0 ? lines[i].replace(/^#\s+/, "") : fallbackName).replace(/[*_`]/g, "").trim() || fallbackName;
  let contact = "";
  for (let j = i + 1; i >= 0 && j < lines.length; j++) {
    const t = lines[j].trim();
    if (!t) continue;
    if (/^#/.test(t)) break;
    contact = t.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[*_`]/g, "").trim();
    break;
  }
  return { name, contact };
}

export type CoverLetterStyle = {
  fontFamily: string;
  fontSizePt: number;
  page: { marginTopIn: number; marginRightIn: number; marginBottomIn: number; marginLeftIn: number };
};

const halfPoints = (pt: number) => Math.round(pt * 2);
const twips = (pt: number) => Math.round(pt * 20);

/** A one-page letter in the selected resume style's font, size and margins. */
export function buildCoverLetterDoc(
  paragraphs: string[],
  header: { name: string; contact: string },
  style: CoverLetterStyle
): Document {
  const font = style.fontFamily;
  const size = halfPoints(Math.max(10.5, style.fontSizePt));
  const run = (text: string, extra: { bold?: boolean; size?: number; color?: string } = {}) =>
    new TextRun({ text, font, size, noProof: true, ...extra });
  const para = (children: TextRun[], after = 10, alignment?: "center" | "both") =>
    new Paragraph({ children, spacing: { after: twips(after), line: 276 }, alignment });
  const date = new Date().toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
  const m = (v: number): `${number}in` => `${Math.max(v, 0.8)}in` as `${number}in`;

  const children: Paragraph[] = [
    para([run(header.name.toUpperCase(), { bold: true, size: halfPoints(18) })], 2, "center"),
    ...(header.contact ? [para([run(header.contact, { color: "555555", size: halfPoints(9.5) })], 18, "center")] : []),
    para([run(date)], 14),
    para([run("Dear Hiring Manager,")], 10),
    ...paragraphs.map((p) => para([run(p)], 10, "both")),
    para([run("Sincerely,")], 2),
    para([run(titleCaseName(header.name))], 0),
  ];

  return new Document({
    sections: [
      {
        properties: {
          page: {
            size: {
              width: sectionPageSizeDefaults.WIDTH,
              height: sectionPageSizeDefaults.HEIGHT,
              orientation: sectionPageSizeDefaults.ORIENTATION,
            },
            margin: {
              top: m(style.page.marginTopIn),
              right: m(style.page.marginRightIn),
              bottom: m(style.page.marginBottomIn),
              left: m(style.page.marginLeftIn),
            },
          },
        },
        children,
      },
    ],
  });
}
