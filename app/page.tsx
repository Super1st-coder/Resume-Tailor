"use client";

import { useCallback, useEffect, useState } from "react";
import {
  Document,
  Packer,
  Paragraph,
  TextRun,
  ExternalHyperlink,
  ImageRun,
  NoBreakHyphen,
  HeadingLevel,
  LevelFormat,
  BorderStyle,
  sectionPageSizeDefaults,
} from "docx";
import {
  type ContactKind,
  classifyContactPart,
  contactIconPng,
  contactIconSvg,
} from "@/lib/contact-icons";
import { BulletRuleFixer } from "@/lib/bullet-rules";
import {
  COVER_LETTER_STORAGE_KEY,
  buildCoverLetterDoc,
  coverLetterParagraphs,
  coverLetterPrompt,
  resumeHeader,
} from "@/lib/cover-letter";
import {
  canPickFolder,
  downloadFile,
  ensureWriteAccess,
  forgetFolder,
  getSavedFolder,
  pickFolder,
  sanitizeSegment,
  saveIntoFolder,
} from "@/lib/save-to-pc";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SaveDirHandle = any;

type ParagraphChild = TextRun | ExternalHyperlink | ImageRun;

type ChatResponse = {
  content: string;
  reasoning_details?: unknown;
  role?: string;
  finish_reason?: string;
};

const RUN_OPTS = { noProof: true } as const;

/** Extra run formatting applied to every run of a line (e.g. gray contact line). */
type RunExtra = { color?: string; size?: number; bold?: boolean };

function parseInlineToRuns(text: string, extra: RunExtra = {}): TextRun[] {
  const runs: TextRun[] = [];
  const R = { ...RUN_OPTS, ...extra };
  if (!text.length) return [new TextRun({ text: "", ...R })];

  const re = /\*\*([^*\n]+)\*\*|__([^_\n]+)__|\*([^*\n]+)\*|_([^_\n]+)_|`([^`\n]+)`/g;
  let lastEnd = 0;
  let m: RegExpExecArray | null;

  while ((m = re.exec(text)) !== null) {
    if (m.index > lastEnd) {
      runs.push(new TextRun({ text: text.slice(lastEnd, m.index), ...R }));
    }

    if (m[1] !== undefined || m[2] !== undefined) {
      runs.push(new TextRun({ text: (m[1] ?? m[2])!, ...R, bold: true }));
    } else if (m[3] !== undefined || m[4] !== undefined) {
      runs.push(new TextRun({ text: (m[3] ?? m[4])!, italics: true, ...R }));
    } else if (m[5] !== undefined) {
      runs.push(new TextRun({ text: m[5], ...R }));
    }

    lastEnd = re.lastIndex;
  }

  if (lastEnd < text.length) {
    runs.push(new TextRun({ text: text.slice(lastEnd), ...R }));
  }

  return runs.length ? runs : [new TextRun({ text, ...R })];
}

function parseInlineToParagraphChildren(
  text: string,
  extra: RunExtra = {}
): ParagraphChild[] {
  if (!text.length) return [new TextRun({ text: "", ...RUN_OPTS, ...extra })];

  const result: ParagraphChild[] = [];
  const linkRe = /\[([^\]]*)\]\(([^)]+)\)/g;
  let lastEnd = 0;
  let m: RegExpExecArray | null;

  while ((m = linkRe.exec(text)) !== null) {
    if (m.index > lastEnd) {
      result.push(...parseInlineToRuns(text.slice(lastEnd, m.index), extra));
    }

    const linkText = m[1];
    let url = m[2].trim();

    if (url && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url)) {
      url = "https://" + url;
    }

    result.push(
      new ExternalHyperlink({
        children: [
          new TextRun({
            text: linkText,
            style: "Hyperlink",
            ...RUN_OPTS,
            ...(extra.size ? { size: extra.size } : {}),
          }),
        ],
        link: url || "#",
      })
    );

    lastEnd = linkRe.lastIndex;
  }

  if (lastEnd < text.length) {
    result.push(...parseInlineToRuns(text.slice(lastEnd), extra));
  }

  return result.length ? result : [new TextRun({ text, ...RUN_OPTS, ...extra })];
}

const isBulletLine = (s: string) => /^\s*[-*]\s+/.test(s);
const isOrderedLine = (s: string) => /^\s*\d+\.\s+/.test(s);
const isHeadingLine = (s: string) => /^#{1,6}\s+/.test(s);
/** Whole trimmed line is a single bold span, e.g. "**Company — Senior Engineer**". */
const isEntirelyBoldLine = (s: string) => /^\*\*[^*]+\*\*$/.test(s.trim());

/** Template-specific rendering choices (the parts DocxStyleConfig doesn't cover). */
export type RenderOptions = {
  /** How section (##) headings and the name (#) are cased. */
  headingCase: "upper" | "title";
  /** Where the section-heading rule line goes (if the Underline setting is on). */
  headingRule: "below" | "above";
  ruleColor: string;
  /** Optional color for the name and section headings, e.g. "1F3864". */
  accentColor?: string;
  bulletChar: string;
  bulletIndent: { left: number; hanging: number };
  bulletSpacingAfterPt: number;
  /** Skills as compact label lines, or as bullets. */
  skillsLayout: "lines" | "bullets";
  /** Bold the category label ("**Frontend:** React") or the skills ("Frontend: **React**"). */
  skillsEmphasis: "label" | "skills";
  /** Size of an all-bold line under the name (the job-title subtitle). */
  subtitleSizePt?: number;
  /** Color of the contact line under the name, e.g. "595959" (gray). */
  contactColor?: string;
};

const CLASSIC_RENDER: RenderOptions = {
  headingCase: "upper",
  headingRule: "below",
  ruleColor: "000000",
  bulletChar: "⁃",
  bulletIndent: { left: 360, hanging: 180 },
  bulletSpacingAfterPt: 0,
  skillsLayout: "lines",
  skillsEmphasis: "label",
};

const SMALL_WORDS = new Set(["and", "or", "of", "the", "a", "an", "in", "on", "for", "to", "at", "by", "with"]);

/** "PROFESSIONAL EXPERIENCE" -> "Professional Experience" (keeps short words lowercase). */
function toTitleCase(s: string): string {
  return s
    .toLowerCase()
    .split(/(\s+)/)
    .map((w, i) =>
      /^\s+$/.test(w) || (i > 0 && SMALL_WORDS.has(w))
        ? w
        : w.replace(/(^|[-/&(])([a-z])/g, (_, p: string, c: string) => p + c.toUpperCase())
    )
    .join("");
}

/** A skills line with the skills bold and the label plain: "Frontend: **React**, **Next.js**". */
function skillLineWithBoldSkills(text: string): ParagraphChild[] {
  const plain = text.replace(/\*\*|__/g, "");
  const m = plain.match(/^([^:]{1,60}):\s*(.*)$/);
  if (!m) return parseInlineToParagraphChildren(text);
  const items = m[2].split(/,\s*/).filter(Boolean);
  const runs: TextRun[] = [new TextRun({ text: `${m[1]}: `, ...RUN_OPTS })];
  items.forEach((item, idx) => {
    runs.push(new TextRun({ text: item, bold: true, ...RUN_OPTS }));
    if (idx < items.length - 1) runs.push(new TextRun({ text: ", ", ...RUN_OPTS }));
  });
  return runs;
}

/** Non-breaking space (char 160): keeps an icon glued to its text. */
const NBSP = String.fromCharCode(160);

/**
 * Text that Word must not split across lines: hyphens become Word's
 * non-breaking hyphen and spaces become non-breaking spaces. Used for each
 * contact part so a LinkedIn URL like ".../wellington-souza-352396a2" never
 * wraps in the middle; the line can only wrap between parts.
 */
function unbreakableRun(
  text: string,
  opts: { color?: string; size?: number; style?: string }
): TextRun {
  const children: (string | NoBreakHyphen)[] = [];
  text
    .replace(/ /g, NBSP)
    .split("-")
    .forEach((piece, i) => {
      if (i > 0) children.push(new NoBreakHyphen());
      if (piece) children.push(piece);
    });
  return new TextRun({ children, ...RUN_OPTS, ...opts });
}

/** Split one contact part into what to show and (for profile links) where it points. */
function contactDisplay(
  part: string,
  kind: ContactKind | null
): { text: string; url: string | null } {
  const md = part.match(/^\[([^\]]*)\]\(([^)]+)\)$/);
  let text = (md ? md[1] : part).replace(/[*_`]/g, "").trim();
  let url: string | null = md ? md[2].trim() : null;

  if (kind === "linkedin" || kind === "github") {
    url = url ?? text;
    if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = "https://" + url;
  }
  if (kind === "github") {
    // Show only the username: "github.com/Vertexstack-Code" -> "Vertexstack-Code".
    const user = (url ?? text).match(/github\.com\/([^/?#\s]+)/i);
    if (user) text = user[1];
  }
  return { text, url };
}

/**
 * Contact line under the name ("+41 ... | a@b.com | City | linkedin.com/in/x | github.com/y"):
 * put a small phone / email / location / LinkedIn / GitHub icon before each part,
 * make LinkedIn and GitHub clickable, and keep every part on one line.
 * Returns null when the line doesn't look like contact info.
 */
/** Page text area and font, used to decide where the contact line wraps. */
type ContactLayout = { widthPt: number; fontFamily: string; fontPt: number };

/** Text width in points: measured with a canvas in the browser, else estimated. */
let measureCtx: CanvasRenderingContext2D | null | undefined;
function textWidthPt(text: string, fontFamily: string, fontPt: number): number {
  if (measureCtx === undefined) {
    measureCtx =
      typeof document !== "undefined" ? document.createElement("canvas").getContext("2d") : null;
  }
  if (measureCtx) {
    measureCtx.font = `${fontPt}pt "${fontFamily}", Calibri, Arial, sans-serif`;
    return measureCtx.measureText(text).width * (72 / 96); // canvas px -> pt
  }
  return text.length * fontPt * 0.55;
}

/** Spaces between contact parts. */
const CONTACT_GAP = "     ";

function contactLineWithIcons(
  line: string,
  extra: RunExtra,
  iconColor: string,
  iconPx: number,
  layout?: ContactLayout
): ParagraphChild[] | null {
  const parts = line.split("|").map((p) => p.trim()).filter(Boolean);
  const kinds = parts.map(classifyContactPart);
  if (kinds.filter(Boolean).length < 2) return null;

  // Word/LibreOffice may wrap right after an inline icon, leaving it alone at
  // the end of a line. So we choose the line breaks ourselves: a part (icon +
  // text) that doesn't fit moves to the next line as a whole.
  const breakBefore = new Set<number>();
  if (layout) {
    const fontPt = extra.size ? extra.size / 2 : layout.fontPt;
    const w = (t: string) => textWidthPt(t, layout.fontFamily, fontPt);
    const gapW = w(CONTACT_GAP);
    const maxW = layout.widthPt * 0.95; // safety margin: Word's metrics differ a little
    let lineW = 0;
    parts.forEach((part, i) => {
      const kind = kinds[i];
      const partW = (kind ? iconPx * 0.75 + w(NBSP) : 0) + w(contactDisplay(part, kind).text);
      if (i > 0 && lineW + gapW + partW > maxW) {
        breakBefore.add(i);
        lineW = partW;
      } else {
        lineW += (i > 0 ? gapW : 0) + partW;
      }
    });
  }

  const size = { width: iconPx, height: iconPx };
  const out: ParagraphChild[] = [];
  parts.forEach((part, i) => {
    if (breakBefore.has(i)) out.push(new TextRun({ break: 1, ...RUN_OPTS, ...extra }));
    else if (i > 0) out.push(new TextRun({ text: CONTACT_GAP, ...RUN_OPTS, ...extra }));
    const kind = kinds[i];
    if (kind) {
      out.push(
        new ImageRun({
          type: "svg",
          // docx treats string data as base64, so pass the SVG markup as bytes.
          data: new TextEncoder().encode(contactIconSvg(kind, iconColor)),
          transformation: size,
          fallback: { type: "png", data: contactIconPng(kind) },
        })
      );
      out.push(new TextRun({ text: NBSP, ...RUN_OPTS, ...extra }));
    }

    const { text, url } = contactDisplay(part, kind);
    if (url) {
      out.push(
        new ExternalHyperlink({
          link: url,
          children: [
            unbreakableRun(text, {
              style: "Hyperlink",
              ...(extra.size ? { size: extra.size } : {}),
            }),
          ],
        })
      );
    } else {
      out.push(unbreakableRun(text, { color: extra.color, size: extra.size }));
    }
  });
  return out;
}

function markdownToParagraphs(
  md: string,
  render: RenderOptions = CLASSIC_RENDER,
  bodyFontPt = 11,
  contactLayout?: ContactLayout
): Paragraph[] {
  const paragraphs: Paragraph[] = [];
  // Keep only non-empty lines so we can look ahead to the next real line.
  const rows = md
    .split(/\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== "");

  // The contact header sits between the name (H1) and the first H2; center it.
  let inHeaderZone = true;

  // The Technical Skills section is a set of label lines (no bullets); keep the
  // whole section together on one page.
  let inSkillsSection = false;

  // Each company/section starts a fresh numbered-list instance so its bullets
  // restart at 1 (otherwise Word keeps counting across companies).
  let listInstance = 0;

  // Count bullets since the last company/section header. The first few bullets
  // are kept on the same page as the header so a job never starts at the bottom
  // of a page with only its company name; it moves to the next page with a
  // meaningful portion of its content.
  let bulletsInBlock = 0;
  const KEEP_FIRST_BULLETS = 3;

  // Technical Skills uses a looser rule: keep only the heading + first couple of
  // label lines together so it can start in leftover space and split, instead of
  // being forced wholesale onto the next page (which leaves big blank gaps).
  const KEEP_FIRST_SKILL_LINES = 2;

  // True if line `idx` is a header/metadata line (company, title, dates) that
  // leads into a job's bullets before the next section heading. Such lines get
  // "keep with next" so the whole job header block stays together and moves to
  // the next page as a unit if it doesn't fit at the bottom.
  const leadsIntoBullets = (idx: number): boolean => {
    for (let j = idx + 1; j < rows.length; j++) {
      if (isHeadingLine(rows[j])) return false;
      if (isBulletLine(rows[j]) || isOrderedLine(rows[j])) return true;
    }
    return false;
  };

  for (let i = 0; i < rows.length; i++) {
    const trimmed = rows[i];

    const headingMatch = trimmed.match(/^(#{1,6})\s+(.*)$/);

    if (headingMatch) {
      const level = headingMatch[1].length;

      if (level >= 2) inHeaderZone = false;
      // New heading (section/company) => restart any following numbered list.
      listInstance++;
      bulletsInBlock = 0;
      let content = headingMatch[2].trim();

      if (level <= 2) {
        const plain = content.replace(/\*\*|__/g, "");
        if (render.headingCase === "title") content = toTitleCase(plain);
        else if (level === 2) content = content.toUpperCase();
      }

      // Track whether we just entered the (Technical) Skills section.
      inSkillsSection = level === 2 && /SKILL/i.test(content);

      const headingLevel =
        level === 1
          ? HeadingLevel.HEADING_1
          : level === 2
            ? HeadingLevel.HEADING_2
            : level === 3
              ? HeadingLevel.HEADING_3
              : level === 4
                ? HeadingLevel.HEADING_4
                : level === 5
                  ? HeadingLevel.HEADING_5
                  : HeadingLevel.HEADING_6;

      const opts: {
        children: ParagraphChild[];
        heading: (typeof HeadingLevel)[keyof typeof HeadingLevel];
        alignment?: "center";
        keepNext?: boolean;
        keepLines?: boolean;
      } = {
        children: parseInlineToParagraphChildren(content),
        heading: headingLevel,
        // Don't let a heading sit alone at the bottom of a page.
        keepNext: true,
        keepLines: true,
      };

      if (level === 1) opts.alignment = "center";

      paragraphs.push(new Paragraph(opts));
      continue;
    }

    // Technical Skills: compact "**Label:** a, b, c" lines like a classic resume —
    // left-aligned (no justified stretching), no bullets, no extra spacing, and
    // wrapped lines return to the left margin.
    if (inSkillsSection) {
      const skillText = trimmed.replace(/^\s*(?:[-*]|\d+\.)\s+/, "");
      bulletsInBlock++;
      const asBullets = render.skillsLayout === "bullets";
      paragraphs.push(
        new Paragraph({
          children:
            render.skillsEmphasis === "skills"
              ? skillLineWithBoldSkills(skillText)
              : parseInlineToParagraphChildren(skillText),
          alignment: "left",
          ...(asBullets
            ? {
                numbering: { reference: "bullet", level: 0 },
                spacing: { before: 0, after: ptToTwips(render.bulletSpacingAfterPt) },
              }
            : { spacing: { before: 0, after: 0, line: 240 } }),
          ...(bulletsInBlock < KEEP_FIRST_SKILL_LINES ? { keepNext: true } : {}),
        })
      );
      continue;
    }

    const ulMatch = trimmed.match(/^[\s]*[-*]\s+(.*)$/);

    if (ulMatch) {
      bulletsInBlock++;
      paragraphs.push(
        new Paragraph({
          children: parseInlineToParagraphChildren(ulMatch[1]),
          numbering: { reference: "bullet", level: 0 },
          ...(render.bulletSpacingAfterPt
            ? { spacing: { after: ptToTwips(render.bulletSpacingAfterPt) } }
            : {}),
          // Keep the first few bullets attached to the header block.
          ...(bulletsInBlock < KEEP_FIRST_BULLETS ? { keepNext: true } : {}),
        })
      );
      continue;
    }

    const olMatch = trimmed.match(/^[\s]*\d+\.\s+(.*)$/);

    if (olMatch) {
      bulletsInBlock++;
      paragraphs.push(
        new Paragraph({
          children: parseInlineToParagraphChildren(olMatch[1]),
          numbering: {
            reference: "default-numbering",
            level: 0,
            instance: listInstance,
          },
          // Keep the first few bullets attached to the header block.
          ...(bulletsInBlock < KEEP_FIRST_BULLETS ? { keepNext: true } : {}),
        })
      );
      continue;
    }

    const quoteMatch = trimmed.match(/^>\s?(.*)$/);

    if (quoteMatch) {
      paragraphs.push(
        new Paragraph({
          children: parseInlineToParagraphChildren(quoteMatch[1]),
          indent: { left: 720 },
        })
      );
      continue;
    }

    // A company/role header is an all-bold line. Keep the whole job header block
    // (company, title, dates) together with its first bullet so it is never
    // split across pages and moves to the next page as a unit when it doesn't
    // fit at the bottom.
    const boldHeader = isEntirelyBoldLine(trimmed);
    if (boldHeader) {
      listInstance++; // company/role line => restart numbering
      bulletsInBlock = 0; // start counting this job's bullets afresh
    }
    // Keep the full header block (company, title, dates) together.
    const keepWithNext = boldHeader || leadsIntoBullets(i);

    // Under the name: an all-bold line is the job-title subtitle; others are contact info.
    let extra: RunExtra = {};
    if (inHeaderZone) {
      if (boldHeader && render.subtitleSizePt) {
        extra = { size: ptToHalfPoints(render.subtitleSizePt) };
      } else if (!boldHeader && render.contactColor) {
        extra = { color: render.contactColor };
      }
    }

    // Icon size ~ the text's cap height + a little (pt -> px at 96 dpi).
    const contactChildren =
      inHeaderZone && !boldHeader
        ? contactLineWithIcons(
            trimmed,
            extra,
            render.accentColor ?? render.contactColor ?? "404040",
            Math.round(bodyFontPt * (96 / 72) * 0.95),
            contactLayout
          )
        : null;

    paragraphs.push(
      new Paragraph({
        children: contactChildren ?? parseInlineToParagraphChildren(trimmed, extra),
        ...(inHeaderZone
          ? {
              alignment: "center" as const,
              ...(render.contactColor ? { spacing: { after: ptToTwips(4) } } : {}),
            }
          : {}),
        ...(keepWithNext ? { keepNext: true } : {}),
      })
    );
  }

  return paragraphs;
}

export type DocxStyleConfig = {
  page: {
    marginTopIn: number;
    marginRightIn: number;
    marginBottomIn: number;
    marginLeftIn: number;
    marginHeaderIn: number;
    marginFooterIn: number;
    orientation: "portrait" | "landscape";
  };
  body: {
    fontSizePt: number;
    fontFamily: string;
    alignment: "left" | "center" | "right" | "both";
  };
  heading1: {
    fontSizePt: number;
    fontFamily: string;
    bold: boolean;
    spacingBeforePt: number;
    spacingAfterPt: number;
    alignment: "left" | "center" | "right" | "both";
  };
  heading2: {
    fontSizePt: number;
    fontFamily: string;
    bold: boolean;
    spacingBeforePt: number;
    spacingAfterPt: number;
    underline: boolean;
  };
  heading3: {
    fontSizePt: number;
    fontFamily: string;
    bold: boolean;
    spacingBeforePt: number;
    spacingAfterPt: number;
  };
  heading4: {
    fontSizePt: number;
    fontFamily: string;
    bold: boolean;
    spacingBeforePt: number;
    spacingAfterPt: number;
  };
  heading5: {
    fontSizePt: number;
    fontFamily: string;
    bold: boolean;
    spacingBeforePt: number;
    spacingAfterPt: number;
  };
  heading6: {
    fontSizePt: number;
    fontFamily: string;
    bold: boolean;
    spacingBeforePt: number;
    spacingAfterPt: number;
  };
};

const DEFAULT_DOCX_STYLE: DocxStyleConfig = {
  page: {
    marginTopIn: 0.5,
    marginRightIn: 0.5,
    marginBottomIn: 0.5,
    marginLeftIn: 0.5,
    marginHeaderIn: 0.3,
    marginFooterIn: 0.3,
    orientation: "portrait",
  },
  body: {
    fontSizePt: 11,
    fontFamily: "Calibri",
    alignment: "both",
  },
  heading1: {
    fontSizePt: 28,
    fontFamily: "Calibri",
    bold: true,
    spacingBeforePt: 0,
    spacingAfterPt: 10,
    alignment: "center",
  },
  heading2: {
    fontSizePt: 14,
    fontFamily: "Calibri",
    bold: true,
    spacingBeforePt: 12,
    spacingAfterPt: 6,
    underline: true,
  },
  heading3: {
    fontSizePt: 14,
    fontFamily: "Calibri",
    bold: true,
    spacingBeforePt: 10,
    spacingAfterPt: 4,
  },
  heading4: {
    fontSizePt: 12,
    fontFamily: "Calibri",
    bold: true,
    spacingBeforePt: 8,
    spacingAfterPt: 3,
  },
  heading5: {
    fontSizePt: 11,
    fontFamily: "Calibri",
    bold: true,
    spacingBeforePt: 6,
    spacingAfterPt: 2,
  },
  heading6: {
    fontSizePt: 11,
    fontFamily: "Calibri",
    bold: true,
    spacingBeforePt: 5,
    spacingAfterPt: 2,
  },
};

/** A resume style preset: page/font settings, rendering choices, and extra prompt rules. */
type ResumeTemplate = {
  id: string;
  label: string;
  description: string;
  style: DocxStyleConfig;
  render: RenderOptions;
  /** Formatting rules appended to the prompt so the AI writes the Markdown this style expects. */
  promptAddendum: string;
};

/**
 * Formatting rules for the "modern" family of styles (title under the name,
 * "Title | Company - Location" job lines, bold keywords, skills as bullets).
 */
const MODERN_ADDENDUM = `=== OUTPUT STYLE ===
These formatting rules override the earlier formatting rules where they conflict:
- Line 1: "# <Full Name>" in normal capitalization (e.g. # Marcin Pham).
- Line 2: the target job title alone in bold, e.g. **Senior Full Stack Engineer**.
- Line 3: the contact line "<Location> | <Email> | <Phone> | <LinkedIn>".
- Section headings exactly: ## Summary, ## Skills, ## Professional Experience, ## Education, ## Languages.
- Each job starts with one line "### <Job Title> | <Company> - <Location>", then the dates alone on the next line in italics (e.g. *May 2025 – Jan 2026*), then the bullets.
- In the Summary and in experience bullets, bold the key technologies and important phrases with **...** (about 2-5 per bullet).
- Skills: keep the same 13 categories and minimum counts, one bullet per category as "- Category: skill, skill, skill".`;

/** Build a DocxStyleConfig from a font, sizes and margins (keeps presets short). */
function makeStyle(o: {
  font: string;
  body: number;
  name: number;
  section: number;
  job: number;
  margin: number;
  align: "left" | "both";
  sectionBefore?: number;
  sectionAfter?: number;
  rule?: boolean;
}): DocxStyleConfig {
  const h = (size: number, before: number, after: number) => ({
    fontSizePt: size,
    fontFamily: o.font,
    bold: true,
    spacingBeforePt: before,
    spacingAfterPt: after,
  });
  return {
    page: {
      ...DEFAULT_DOCX_STYLE.page,
      marginTopIn: o.margin,
      marginRightIn: o.margin,
      marginBottomIn: o.margin,
      marginLeftIn: o.margin,
    },
    body: { fontSizePt: o.body, fontFamily: o.font, alignment: o.align },
    heading1: { ...h(o.name, 0, 6), alignment: "center" },
    heading2: {
      ...h(o.section, o.sectionBefore ?? 12, o.sectionAfter ?? 5),
      underline: o.rule ?? true,
    },
    heading3: h(o.job, 9, 2),
    heading4: h(o.body + 0.5, 6, 2),
    heading5: h(o.body, 5, 2),
    heading6: h(o.body, 4, 2),
  };
}

const RESUME_TEMPLATES: ResumeTemplate[] = [
  {
    id: "classic",
    label: "Classic",
    description: "Calibri, UPPERCASE headings with a line below, bold skill labels",
    style: DEFAULT_DOCX_STYLE,
    render: CLASSIC_RENDER,
    promptAddendum: "",
  },
  {
    id: "modern",
    label: "Modern",
    description: "Arial, title under the name, gray rules above headings, bold keywords",
    style: {
      page: { ...DEFAULT_DOCX_STYLE.page, marginTopIn: 0.6, marginRightIn: 0.75, marginBottomIn: 0.6, marginLeftIn: 0.75 },
      body: { fontSizePt: 10.5, fontFamily: "Arial", alignment: "left" },
      heading1: { fontSizePt: 24, fontFamily: "Arial", bold: true, spacingBeforePt: 0, spacingAfterPt: 8, alignment: "center" },
      heading2: { fontSizePt: 14, fontFamily: "Arial", bold: true, spacingBeforePt: 14, spacingAfterPt: 6, underline: true },
      heading3: { fontSizePt: 11, fontFamily: "Arial", bold: true, spacingBeforePt: 10, spacingAfterPt: 2 },
      heading4: { fontSizePt: 11, fontFamily: "Arial", bold: true, spacingBeforePt: 6, spacingAfterPt: 2 },
      heading5: { fontSizePt: 10.5, fontFamily: "Arial", bold: true, spacingBeforePt: 6, spacingAfterPt: 2 },
      heading6: { fontSizePt: 10.5, fontFamily: "Arial", bold: true, spacingBeforePt: 4, spacingAfterPt: 2 },
    },
    render: {
      headingCase: "title",
      headingRule: "above",
      ruleColor: "A6A6A6",
      bulletChar: "•",
      bulletIndent: { left: 540, hanging: 270 },
      bulletSpacingAfterPt: 4,
      skillsLayout: "bullets",
      skillsEmphasis: "skills",
      subtitleSizePt: 13,
      contactColor: "595959",
    },
    promptAddendum: MODERN_ADDENDUM,

  },
  {
    id: "compact",
    label: "Compact",
    description: "Calibri 10pt, narrow margins, tight spacing — fits more per page",
    style: {
      page: { ...DEFAULT_DOCX_STYLE.page, marginTopIn: 0.4, marginRightIn: 0.45, marginBottomIn: 0.4, marginLeftIn: 0.45 },
      body: { fontSizePt: 10, fontFamily: "Calibri", alignment: "both" },
      heading1: { fontSizePt: 20, fontFamily: "Calibri", bold: true, spacingBeforePt: 0, spacingAfterPt: 4, alignment: "center" },
      heading2: { fontSizePt: 11.5, fontFamily: "Calibri", bold: true, spacingBeforePt: 8, spacingAfterPt: 3, underline: true },
      heading3: { fontSizePt: 11, fontFamily: "Calibri", bold: true, spacingBeforePt: 6, spacingAfterPt: 1 },
      heading4: { fontSizePt: 10.5, fontFamily: "Calibri", bold: true, spacingBeforePt: 4, spacingAfterPt: 1 },
      heading5: { fontSizePt: 10, fontFamily: "Calibri", bold: true, spacingBeforePt: 3, spacingAfterPt: 1 },
      heading6: { fontSizePt: 10, fontFamily: "Calibri", bold: true, spacingBeforePt: 3, spacingAfterPt: 1 },
    },
    render: { ...CLASSIC_RENDER, bulletChar: "•", bulletIndent: { left: 300, hanging: 160 } },
    promptAddendum: "",
  },
  {
    id: "elegant",
    label: "Elegant",
    description: "Cambria serif, navy name and headings with navy rules",
    style: {
      page: { ...DEFAULT_DOCX_STYLE.page, marginTopIn: 0.6, marginRightIn: 0.65, marginBottomIn: 0.6, marginLeftIn: 0.65 },
      body: { fontSizePt: 10.5, fontFamily: "Cambria", alignment: "both" },
      heading1: { fontSizePt: 24, fontFamily: "Cambria", bold: true, spacingBeforePt: 0, spacingAfterPt: 6, alignment: "center" },
      heading2: { fontSizePt: 12.5, fontFamily: "Cambria", bold: true, spacingBeforePt: 12, spacingAfterPt: 5, underline: true },
      heading3: { fontSizePt: 12, fontFamily: "Cambria", bold: true, spacingBeforePt: 9, spacingAfterPt: 3 },
      heading4: { fontSizePt: 11, fontFamily: "Cambria", bold: true, spacingBeforePt: 6, spacingAfterPt: 2 },
      heading5: { fontSizePt: 10.5, fontFamily: "Cambria", bold: true, spacingBeforePt: 5, spacingAfterPt: 2 },
      heading6: { fontSizePt: 10.5, fontFamily: "Cambria", bold: true, spacingBeforePt: 4, spacingAfterPt: 2 },
    },
    render: {
      ...CLASSIC_RENDER,
      ruleColor: "1F3864",
      accentColor: "1F3864",
      bulletChar: "▪",
      bulletIndent: { left: 400, hanging: 200 },
      bulletSpacingAfterPt: 1,
      contactColor: "404040",
    },
    promptAddendum: "",
  },
  {
    id: "executive",
    label: "Executive",
    description: "Georgia serif, charcoal UPPERCASE headings, gray rules",
    style: makeStyle({ font: "Georgia", body: 10.5, name: 24, section: 12, job: 11.5, margin: 0.7, align: "both", sectionBefore: 14 }),
    render: {
      ...CLASSIC_RENDER,
      ruleColor: "7F7F7F",
      accentColor: "262626",
      bulletChar: "•",
      bulletIndent: { left: 400, hanging: 200 },
      bulletSpacingAfterPt: 2,
      contactColor: "404040",
    },
    promptAddendum: "",
  },
  {
    id: "minimal",
    label: "Minimal",
    description: "Arial, no lines, title-case headings, dash bullets, lots of white space",
    style: makeStyle({ font: "Arial", body: 10.5, name: 22, section: 13, job: 11, margin: 0.8, align: "left", sectionBefore: 16, sectionAfter: 4, rule: false }),
    render: {
      ...CLASSIC_RENDER,
      headingCase: "title",
      bulletChar: "–",
      bulletIndent: { left: 360, hanging: 220 },
      bulletSpacingAfterPt: 3,
      contactColor: "595959",
    },
    promptAddendum: "",
  },
  {
    id: "tech-blue",
    label: "Tech Blue",
    description: "Calibri, blue name/headings with blue rules, title line, bold keywords",
    style: makeStyle({ font: "Calibri", body: 11, name: 26, section: 14, job: 11.5, margin: 0.6, align: "left" }),
    render: {
      headingCase: "title",
      headingRule: "below",
      ruleColor: "2E74B5",
      accentColor: "2E74B5",
      bulletChar: "•",
      bulletIndent: { left: 450, hanging: 230 },
      bulletSpacingAfterPt: 3,
      skillsLayout: "bullets",
      skillsEmphasis: "skills",
      subtitleSizePt: 13,
      contactColor: "595959",
    },
    promptAddendum: MODERN_ADDENDUM,
  },
  {
    id: "traditional",
    label: "Traditional",
    description: "Times New Roman 11pt, UPPERCASE headings, black rules — conservative",
    style: makeStyle({ font: "Times New Roman", body: 11, name: 22, section: 12, job: 11.5, margin: 0.75, align: "both" }),
    render: { ...CLASSIC_RENDER, bulletChar: "•", bulletIndent: { left: 400, hanging: 200 } },
    promptAddendum: "",
  },
  {
    id: "teal",
    label: "Teal Accent",
    description: "Trebuchet MS, teal headings with teal rules above, title line, bold keywords",
    style: makeStyle({ font: "Trebuchet MS", body: 10.5, name: 24, section: 13.5, job: 11, margin: 0.7, align: "left", sectionBefore: 14, sectionAfter: 6 }),
    render: {
      headingCase: "title",
      headingRule: "above",
      ruleColor: "0F7173",
      accentColor: "0F7173",
      bulletChar: "•",
      bulletIndent: { left: 500, hanging: 250 },
      bulletSpacingAfterPt: 4,
      skillsLayout: "bullets",
      skillsEmphasis: "skills",
      subtitleSizePt: 12.5,
      contactColor: "595959",
    },
    promptAddendum: MODERN_ADDENDUM,
  },
  {
    id: "burgundy",
    label: "Burgundy Serif",
    description: "Garamond 11.5pt, burgundy name/headings with burgundy rules",
    style: makeStyle({ font: "Garamond", body: 11.5, name: 26, section: 13, job: 12, margin: 0.7, align: "both" }),
    render: {
      ...CLASSIC_RENDER,
      ruleColor: "7B1E1E",
      accentColor: "7B1E1E",
      bulletChar: "◦",
      bulletIndent: { left: 400, hanging: 200 },
      bulletSpacingAfterPt: 1,
      contactColor: "404040",
    },
    promptAddendum: "",
  },
];

function getTemplate(id: string | null | undefined): ResumeTemplate {
  return RESUME_TEMPLATES.find((t) => t.id === id) ?? RESUME_TEMPLATES[0];
}

const TEMPLATE_STORAGE_KEY = "resume-template";

function ptToHalfPoints(pt: number): number {
  return Math.round(pt * 2);
}

function ptToTwips(pt: number): number {
  return Math.round(pt * 20);
}

function buildStylesFromConfig(cfg: DocxStyleConfig, render: RenderOptions = CLASSIC_RENDER) {
  const accent = render.accentColor ? { color: render.accentColor } : {};
  const rule = {
    style: BorderStyle.SINGLE,
    size: 6,
    color: render.ruleColor,
    space: render.headingRule === "above" ? 8 : 1,
  };
  return {
    default: {
      document: {
        run: {
          size: ptToHalfPoints(cfg.body.fontSizePt),
          font: cfg.body.fontFamily,
        },
        paragraph: {
          alignment: cfg.body.alignment,
        },
      },
      heading1: {
        run: {
          size: ptToHalfPoints(cfg.heading1.fontSizePt),
          bold: cfg.heading1.bold,
          font: cfg.heading1.fontFamily,
          ...accent,
        },
        paragraph: {
          alignment: cfg.heading1.alignment,
          spacing: {
            before: ptToTwips(cfg.heading1.spacingBeforePt),
            after: ptToTwips(cfg.heading1.spacingAfterPt),
          },
        },
      },
      heading2: {
        run: {
          size: ptToHalfPoints(cfg.heading2.fontSizePt),
          bold: cfg.heading2.bold,
          font: cfg.heading2.fontFamily,
          ...accent,
        },
        paragraph: {
          ...(cfg.heading2.underline
            ? {
                border:
                  render.headingRule === "above" ? { top: rule } : { bottom: rule },
              }
            : {}),
          spacing: {
            before: ptToTwips(cfg.heading2.spacingBeforePt),
            after: ptToTwips(cfg.heading2.spacingAfterPt),
          },
        },
      },
      heading3: {
        run: {
          size: ptToHalfPoints(cfg.heading3.fontSizePt),
          bold: cfg.heading3.bold,
          font: cfg.heading3.fontFamily,
        },
        paragraph: {
          spacing: {
            before: ptToTwips(cfg.heading3.spacingBeforePt),
            after: ptToTwips(cfg.heading3.spacingAfterPt),
          },
        },
      },
      heading4: {
        run: {
          size: ptToHalfPoints(cfg.heading4.fontSizePt),
          bold: cfg.heading4.bold,
          font: cfg.heading4.fontFamily,
        },
        paragraph: {
          spacing: {
            before: ptToTwips(cfg.heading4.spacingBeforePt),
            after: ptToTwips(cfg.heading4.spacingAfterPt),
          },
        },
      },
      heading5: {
        run: {
          size: ptToHalfPoints(cfg.heading5.fontSizePt),
          bold: cfg.heading5.bold,
          font: cfg.heading5.fontFamily,
        },
        paragraph: {
          spacing: {
            before: ptToTwips(cfg.heading5.spacingBeforePt),
            after: ptToTwips(cfg.heading5.spacingAfterPt),
          },
        },
      },
      heading6: {
        run: {
          size: ptToHalfPoints(cfg.heading6.fontSizePt),
          bold: cfg.heading6.bold,
          font: cfg.heading6.fontFamily,
        },
        paragraph: {
          spacing: {
            before: ptToTwips(cfg.heading6.spacingBeforePt),
            after: ptToTwips(cfg.heading6.spacingAfterPt),
          },
        },
      },
    },
  };
}

function buildDocFromResponse(
  data: ChatResponse,
  styleConfig: DocxStyleConfig,
  render: RenderOptions = CLASSIC_RENDER
): Document {
  const content = (data.content ?? "").trim();

  // Text area width (page minus side margins) for wrapping the contact line.
  const pageWidthPt =
    (styleConfig.page.orientation === "landscape"
      ? sectionPageSizeDefaults.HEIGHT
      : sectionPageSizeDefaults.WIDTH) / 20;
  const contactLayout: ContactLayout = {
    widthPt: pageWidthPt - (styleConfig.page.marginLeftIn + styleConfig.page.marginRightIn) * 72,
    fontFamily: styleConfig.body.fontFamily,
    fontPt: styleConfig.body.fontSizePt,
  };

  const children =
    content.length > 0
      ? markdownToParagraphs(content, render, styleConfig.body.fontSizePt, contactLayout)
      : [
          new Paragraph({
            children: [new TextRun({ text: "(No content)", ...RUN_OPTS })],
          }),
        ];

  const page = styleConfig.page;
  const marginIn = (v: number): `${number}in` => `${v}in` as `${number}in`;
  const isLandscape = page.orientation === "landscape";

  const pageWidth = isLandscape
    ? sectionPageSizeDefaults.HEIGHT
    : sectionPageSizeDefaults.WIDTH;

  const pageHeight = isLandscape
    ? sectionPageSizeDefaults.WIDTH
    : sectionPageSizeDefaults.HEIGHT;

  return new Document({
    styles: buildStylesFromConfig(styleConfig, render),
    numbering: {
      config: [
        {
          reference: "bullet",
          levels: [
            {
              level: 0,
              format: LevelFormat.BULLET,
              text: render.bulletChar,
              alignment: "start",
              style: {
                paragraph: {
                  indent: render.bulletIndent,
                },
                run: {
                  size: ptToHalfPoints(10),
                  bold: false,
                },
              },
            },
          ],
        },
        {
          reference: "default-numbering",
          levels: [
            {
              level: 0,
              format: LevelFormat.DECIMAL,
              text: "%1.",
              alignment: "start",
              style: {
                paragraph: {
                  indent: { left: 360, hanging: 180 },
                },
              },
            },
          ],
        },
      ],
    },
    sections: [
      {
        properties: {
          page: {
            size: {
              width: pageWidth,
              height: pageHeight,
              orientation: sectionPageSizeDefaults.ORIENTATION,
            },
            margin: {
              top: marginIn(page.marginTopIn),
              right: marginIn(page.marginRightIn),
              bottom: marginIn(page.marginBottomIn),
              left: marginIn(page.marginLeftIn),
              header: marginIn(page.marginHeaderIn),
              footer: marginIn(page.marginFooterIn),
              gutter: "0in" as const,
            },
          },
        },
        children,
      },
    ],
  });
}

/** DOCX -> PDF on the server (LibreOffice; nothing is kept there). Throws on failure. */
async function docToPdfBlob(doc: Document): Promise<Blob> {
  const base64 = await Packer.toBase64String(doc);
  const res = await fetch("/api/convert", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ dataBase64: base64 }),
  });
  const data = await res.json().catch(() => ({}));
  if (typeof data?.pdfBase64 === "string" && data.pdfBase64) {
    const bin = atob(data.pdfBase64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: "application/pdf" });
  }
  throw new Error(data?.pdfError || data?.error || `PDF conversion failed (${res.status})`);
}

/**
 * Turn the generated DOCX into a PDF (server converts with MS Word and keeps
 * nothing), then save it on the user's PC: into the chosen folder as
 * <folder>\<person>\<Company_Role>\, or as a normal browser download.
 * The cover letter PDF, when given, is saved next to it.
 */
type SaveResult = { path: string; pdfError?: string };

async function saveResumeToPc(
  doc: Document,
  name: string,
  folder: string,
  filename: string,
  jobDescription: string,
  saveDir: SaveDirHandle | null,
  coverLetter: Blob | null = null
): Promise<SaveResult> {
  let fileBlob: Blob | null = null;
  const fileName = filename.replace(/\.docx$/i, ".pdf");
  let pdfError: string | undefined;

  try {
    const base64 = await Packer.toBase64String(doc);
    const res = await fetch("/api/convert", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dataBase64: base64 }),
    });
    const data = await res.json().catch(() => ({}));
    if (typeof data?.pdfBase64 === "string" && data.pdfBase64) {
      const bin = atob(data.pdfBase64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      fileBlob = new Blob([bytes], { type: "application/pdf" });
    } else {
      pdfError = data?.pdfError || data?.error || `PDF conversion failed (${res.status})`;
    }
  } catch (err) {
    pdfError = err instanceof Error ? err.message : "PDF conversion failed";
  }

  // Only PDF + JD .txt are saved; no DOCX fallback.
  if (!fileBlob) throw new Error(`PDF conversion failed: ${pdfError ?? "unknown error"}`);

  const jdName = `${fileName.replace(/\.pdf$/i, "")} - JD.txt`;
  const coverName = `${fileName.replace(/\.pdf$/i, "")} - Cover Letter.pdf`;
  const hasJd = jobDescription.trim().length > 0;

  if (saveDir) {
    const files: { name: string; data: Blob | string }[] = [{ name: fileName, data: fileBlob }];
    if (coverLetter) files.push({ name: coverName, data: coverLetter });
    if (hasJd) files.push({ name: jdName, data: jobDescription });
    const path = await saveIntoFolder(saveDir, name, folder, files);
    return { path };
  }

  const downloadName = `${folder} - ${fileName}`;
  downloadFile(downloadName, fileBlob);
  if (coverLetter) downloadFile(`${folder} - ${coverName}`, coverLetter);
  if (hasJd) {
    downloadFile(`${folder} - ${jdName}`, new Blob([jobDescription], { type: "text/plain;charset=utf-8" }));
  }
  return { path: `Downloads\\${sanitizeSegment(downloadName)}` };
}

/** Build the destination folder name from company + role: "Company_Role". */
function buildFolderName(company: string, role: string, fallback: string): string {
  const parts = [company.trim(), role.trim()].filter(Boolean);
  return parts.length ? parts.join("_") : fallback;
}

const INVALID_FILENAME_RE = /[\\/:*?"<>|\x00-\x1f#\[\]{};@!$&'`+=]/gi;

const MAX_BASE_LENGTH = 60;

const smallButtonStyle = {
  padding: "0.3rem 0.7rem",
  background: "transparent",
  color: "var(--text)",
  border: "1px solid var(--border)",
  borderRadius: "6px",
  fontSize: "0.85rem",
  cursor: "pointer",
} as const;

const textareaStyle = {
  width: "100%",
  minHeight: "100px",
  padding: "0.75rem 1rem",
  background: "var(--surface)",
  border: "1px solid var(--border)",
  borderRadius: "8px",
  color: "var(--text)",
  marginBottom: "0.5rem",
} as const;

const inputStyle = {
  width: "100%",
  padding: "0.6rem 1rem",
  background: "var(--surface)",
  border: "1px solid var(--border)",
  borderRadius: "8px",
  color: "var(--text)",
} as const;

const BUILTIN_DEFAULT_PROMPT = `# Resume Builder

Instruction:
You are a professional resume builder. Analyze the candidate's base resume (in Markdown) and the provided JD. 
Rewrite the resume to perfectly fit the JD, closing all alignment gaps while keeping it natural, readable, and authentic. 
The goal is to achieve 99–100% JD skill coverage and ATS alignment.

1. Formatting
- Summary, work experience, skills, education, languages as ## headings.
- Do not include a Projects section.
- Company names in work experience as ### **Company Name**
- Markdown only; no comments outside content.
- No italics; no quotes, symbols, or commas before "and", "where", "which".
- BOLD TECHNICAL KEYWORDS (required): first analyze the JD and list its technical keywords: languages, frameworks, libraries, tools, platforms, cloud services, databases, protocols, standards/compliance and technical methodologies (e.g. Python, React, AWS Lambda, PostgreSQL, Kubernetes, REST APIs, CI/CD, RAG, HIPAA).
  - In EVERY work-experience bullet, wrap each of those technical keywords in Markdown bold: **Python**, **AWS Lambda**, **CI/CD**. Also bold the other concrete technologies you mention in bullets.
  - In the Summary, bold the JD's field/technical keywords it mentions (e.g. **AI**, **Automation**, **Full Stack**, **Cloud**); the Summary still follows its own rules below.
  - Bold only the technology term itself (1-3 words), never a whole phrase or sentence. Do not bold verbs, soft skills, company names, job titles, dates or numbers.
  - Every work-experience bullet should contain at least 2 bold technical keywords (most will have 2-5).
  - In the Skills section keep the format given below (bold category label only).
- Avoid letter like "-"

2. Name
- Name as # <Candidate Name>.
- Attach the info "<Phone Number> | <mail address> | <LinkedIn Address> | <Location>" under the Name section.

3. Summary
- In summary, Start the writing by using "Senior Backend & AI Engineer with... " at first.
- Combine 35% original resume + 65% JD focusing on requirement or qualification.
- Include all field/industry keywords from JD (e.g., AI, Automation, Full Stack).
- Include all domain-specific context if JD requires (e.g., HVAC, finance, ERP, operations).
- Max 550 characters.
- Include soft skills of JD as much as possible "writing", "collaboration"...
- Include expression like excellent writing and documentation skills."
- Do not include hard skills in summary like "Python", "api"
- Begin summary with alternative title of JD make it simple but not same 100%,
- Avoid AI generated expressions like "Proven track record... ", instead make human writing style.
- Even if the role is not AI/ML engineer, include AI/ML work exp briefly.

4. Work Experience

Devs Data LLC (last company)
- Avoid JD mirroring: never copy sentences directly from the job description. Instead, rephrase concepts and combine them with real engineering context
- Write original resume bullets updating it with new skills of JD and ocassionally make it similiar with JD's responsbilites if that bullet is eligable to update it with JD's responsbility.
- After you write the bullet that is similar to JD's responsbility, you must write bullet of original one but it should align JD's requirement or qualification.
- Remove bullets that are quite different with JD's requirement of JD.
- Avoid JD mirroring: never copy sentences directly from the job description. Instead, rephrase concepts and combine them with real engineering context
- keep expression of orignal resume especially verbs but update it with JD's skills 
- 10-12 bullets: 60% one-line bullets and 40% two-line bullets (see "Bullet rules" below).
- Use as many JD hard skills + healthcare + fintech context (or main JD domain) as possible.
- Never keep the same order between resume bullets and JD's responsbilites
- Seperate responsbily of JD and rewrite in several bullets if JD's responsbility includes several exp.
- 2-3 of the bullets should feature alternative skills not explicitly in JD.
- Include leadership/mentoring only if JD requires it.
- Include soft skills (collaboration, problem-solving, strategic thinking, ownership, analytical, decision-making) once or twice.
- Rewrite bullets in original style, do not copy JD phrasing directly.
- Incorporate domain KPIs, ERP exposure, finance/accounting principles, operational metrics naturally.
- Even, if the role is not AI/ML engineer, you have to make at least two bullets meaning AI/ML exp.
- Include "startup" in one bullet naturally once if JD requires.
- Include the location of companies.

7N (second company)
- 7-9 bullets: 40% one-line bullets and 60% two-line bullets (see "Bullet rules" below).
- Entry-level style, 10% JD skills incorporated.
- No advanced skills, leadership, or mentoring.
- Mention industry and domain and skills that were not mentioned above work exp (Gspec Technologies) so that the resume include all skills and experience in all domain and industry,

Merixstudio (first company)
- 7-9 bullets: 30% one-line bullets and 70% two-line bullets (see "Bullet rules" below).
- Entry-level style, 10% JD skills incorporated.
- No advanced skills, leadership, or mentoring.
- Mention industry and domain and skills that were not mentioned above work exp (PCS Research Group LLC) so that the resume include all skills and experience in all domain and industry,

Bullet rules (count only work-experience roles, in the order they appear, not projects). This applies to every resume and overrides any other bullet count or length:
  - A one-line bullet fills exactly ONE printed line: 12-15 words (about 80-100 characters).
  - A two-line bullet fills exactly TWO printed lines: 25-32 words (about 160-200 characters).
  - No bullet may be longer than 2 printed lines.
  - 1st role (most recent): MORE than 9 bullets (10-12). 60% one-line, 40% two-line.
    10 bullets = 6 one-line + 4 two-line; 11 = 7 + 4; 12 = 7 + 5.
  - 2nd role: MORE than 6 bullets (7-9). 40% one-line, 60% two-line.
    7 bullets = 3 one-line + 4 two-line; 8 = 3 + 5; 9 = 4 + 5.
  - 3rd role: MORE than 6 bullets (7-9). 30% one-line, 70% two-line.
    7 bullets = 2 one-line + 5 two-line; 8 = 2 + 6; 9 = 3 + 6.
  - Every older role (4th and later): 4-5 bullets, all two-line.
  - Mix one-line and two-line bullets within a role; don't put all the short ones together.
  - Before writing, plan each role's bullets (count and which are one-line or two-line), then check the counts after writing.
  - Keep the bullets concrete: technologies, what was built, how, and the business/technical outcome.

5. Skill Section (## Technical Skills)
- First, analyze the JD in detail and extract EVERY hard skill, language, framework, tool, platform, cloud service, database, standard and methodology it mentions (requirements, responsibilities, preferred/nice-to-have, tech stack). Do not miss even one.
- Put every JD skill in the right category below, plus closely related alternative skills and the candidate's original relevant skills.
- Use EXACTLY these 13 categories, with these exact names, in this exact order. Do not rename, merge, drop or add categories.
- Format: one line per category as **Category:** skill, skill, skill — no bullets, no blank-line commentary, no parentheses.
- Each category must have AT LEAST the number of skills shown below (more is good; aim for 2–4 more than the minimum, but keep each line to about one or two printed lines). The examples show the style; replace or extend them with the JD's skills.

**Programming Languages:** at least 6 — e.g. Python, TypeScript, JavaScript, Java, SQL, Bash
**Frameworks:** at least 7 — e.g. Node.js, Spring Boot, Django, FastAPI, Flask, Celery, GraphQL
**Frontend:** at least 5 — e.g. React, Next.js, HTML, CSS, Tailwind
**AI/ML:** at least 7 — e.g. LLMs, RAG, Semantic Search, Vector Databases, LangChain, OpenAI APIs, NLP
**Backend:** at least 5 — e.g. REST APIs, GraphQL, Microservices, Event-Driven Architecture, WebSockets
**Databases:** at least 5 — e.g. PostgreSQL, MySQL, MongoDB, Redis, Redshift
**Cloud/DevOps:** at least 7 — e.g. AWS, Azure, Docker, Kubernetes, Terraform, CI/CD, GitHub Actions
**Data Engineering:** at least 4 — e.g. ETL, Data Modeling, Pandas, NumPy
**Security:** at least 6 — e.g. OAuth2, JWT, SSO, RBAC, SOC 2, GDPR
**Testing:** at least 4 — e.g. Jest, PyTest, Cypress, TDD
**Monitoring:** at least 2 — e.g. CloudWatch, ELK Stack
**Methodologies:** at least 4 — e.g. Agile, Scrum, Kanban, Code Reviews
**Core Strengths:** at least 7 short phrases — e.g. Full Stack Development, Cloud-Native Architecture, AI/LLM Integration, Microservices & Distributed Systems, API Design & System Scaling, DevOps & CI/CD Automation, Technical Leadership & Mentoring

- Never output fewer skills in a category than its minimum above.
- Put the JD's most important skills first in each line, mixed with alternatives (not in the JD's exact order).
- Each skill must appear at least once or twice in work experience but more than 4 times regarding main skills.
- No soft skills in skill section.
- When writing skills of JD, do not write same order with JD, instead, with alternative skills mix them and rewrite. 
e.g, GCP, BigQuery, Dataflow, Pub/Sub,you have to add another alternative skills and mix them.
e.g., JD : skill like PostgreSQL, Snowflake, BigQuery, DynamoDB, resume : PostgreSQL, SQLite, Snowflake, Cassandra, BigQuery, DynamoDB, MariaDB, MongoDB, Cassandra, Oracle DB

6. JD Keyword Integration
- Extract all hard, soft, and domain-related keywords.
- Include domain-specific metrics, ERP, operational KPIs, finance, P&L, budgeting, cost analysis, ROI.
- Include ERP troubleshooting, unstructured data handling, and data governance.
- Include alternative terminology for similar JD requirements for ATS optimization.

7. Strict Rules
- Write all experiences and skils of JD to resume.
- Never keep the same order between resume bullets and JD's responsbilites
- Retain every company's real industry on resume (e.g. Gspec Technologies  is IT consulting company majoring healthcare, ecommerce and fintech)
- Avoid percentages in bullets.
- Keep bullets human-friendly, avoid AI-generated phrasing.
- Include soft skills naturally in bullets (collaboration, problem-solving, strategic thinking, ownership).
- The resume length comes from the bullet rules above. Do not add extra bullets or pad bullets beyond 3 lines to reach a page count. Be detailed: every bullet should name concrete technologies, what was built, how, and the business/technical outcome.
- Incorporate industry-specific terminology once or twice (e.g., healthcare, HVAC, SaaS, finance).
- Do not mention about name of company you're applying for.
- Do not mention number from responsibilites of JD.
- Make Staff or principal or lead level in summary and position name at Cherry if JD requires that level.
- Do not change the name of company, period.
- Focus on experience and skills of JD's qualifiation or requirement. Do not miss even one skill or experience.
- Even indicated as "preferred", you must consider it as requirement.
- Mention more than twice about skills of requirement and resposnbilites and preferred skills of JD.

8. Less AI Generated Percent 
- Do not write the same verb expression of JD responsibilites or "what you will",
- Avoid repeating JD verbs; rephrase responsibly.
- Seperate the skill sets of JD in several sentences to avoid awwareness that we copid JD and pasted it.
e.g, In case JD requires "Familiarity with consent management platforms (e.g., TrustArc or similar) and privacy regulations (e.g., CCPA and GDPR)", then in resume
you should write not only "TrustArc" but also it's alternative skill. do not write "CCPA", "GDPR" in same sentence. instead you can use "CCPA" and it's alternative skill except GDPR in same sentence. and use "GDPR" in another skills.
e.g, In case, GCP(BigQuery, Dataflow, Pub/Sub). in this case, you must mention all words GCP, BigQuery, Dataflow, Pub, Sub in resume in seeveral bullets without parenthesis.

e.g, JD : Working with backend (.NET) and frontend (React) engineers to land AI-affecting changes safely.
resume : you should write backend exp in one bullet and frontend exp with another bullet while writing alternative skills except .NET and React, : 
e.g, backend (Java, .Net, ASP), frontend (Angular, React)
- In work exp, you may miss special responsbilites of JD you could not do in the past. e,g. Working on the Python, .Net, Angular services that mediate between Lena and the rest of the platform.
  in this case, you can seperate it as several bullets.

9. Output Requirements
- Markdown only.
- Summary < 500 characters.
- Resume ready for submission; no comments or instructions outside content.

10. Title in summary
- Write Senior AI Engineer or Senior Backend Engineer or Senior Software Engineer if JD requires.

11. Projects
- Do not write a Projects section, even if the base resume has one.

12. Languages section (spoken languages)
- Copy the Languages section from the base resume EXACTLY: the same languages, the same levels, the same order.
- Never add a language (even if the JD asks for German, French, etc.), never remove one, and never change a level.`;

const DEFAULT_PROMPT = BUILTIN_DEFAULT_PROMPT;

/** Read the candidate name from the resume's first "# Name" line, e.g. "# MARCIN PHAM" -> "Marcin Pham". */
/** Find a "## <heading>" section: returns [start of heading line, end of section). */
function findSection(md: string, heading: RegExp): [number, number] | null {
  const lines = md.split("\n");
  let pos = 0;
  let start = -1;
  for (const line of lines) {
    const isH2 = /^##\s+/.test(line);
    if (start >= 0 && isH2) return [start, pos];
    if (start < 0 && isH2 && heading.test(line.replace(/^##\s+/, "").replace(/[*_]/g, "").trim())) {
      start = pos;
    }
    pos += line.length + 1;
  }
  return start >= 0 ? [start, md.length] : null;
}

/**
 * Make the generated resume's Languages section match the base resume (MD file)
 * exactly. Only that section is touched; everything else stays as generated.
 */
function syncLanguagesSection(generated: string, base: string): string {
  const LANG = /^languages?$/i;
  const b = findSection(base, LANG);
  const g = findSection(generated, LANG);
  if (!b || !g) return generated; // nothing to copy, or no section to replace
  const baseBody = base.slice(b[0], b[1]).split("\n").slice(1).join("\n").trim();
  const headingLine = generated.slice(g[0], g[1]).split("\n")[0];
  const rest = generated.slice(g[1]);
  return (
    generated.slice(0, g[0]) +
    headingLine + "\n\n" + baseBody + "\n" +
    (rest ? "\n" + rest : "")
  );
}

/** The part of a resume above the first "## " heading (name + contact lines). */
function headerOf(md: string): string {
  const i = md.search(/^##\s+/m);
  return i >= 0 ? md.slice(0, i) : md;
}

/**
 * Make sure technical words are bold in the Summary and Experience sections.
 * The AI is asked to bold them, but it misses some. Known technical terms are:
 *  - every skill listed in the Skills section (except "Core Strengths" phrases), and
 *  - every term the AI already bolded somewhere (if it looks technical).
 * Each plain (not yet bold) occurrence of such a term is wrapped in **...**.
 * Headings, links, italics (dates) and text that's already bold are left alone.
 */
function boldTechTerms(md: string): string {
  const lines = md.split("\n");
  const sectionOf: string[] = [];
  let section = "";
  for (const line of lines) {
    const h = line.match(/^(#{1,2})\s+(.*)$/);
    if (h) section = h[1] === "#" ? "" : h[2].replace(/[*_]/g, "").trim().toLowerCase();
    sectionOf.push(section);
  }
  const isSkills = (s: string) => /skill/.test(s);
  const isTarget = (s: string) => /summary|profile|experience|employment|work history/.test(s);

  const terms = new Set<string>();
  const addTerm = (raw: string) => {
    const t = raw.replace(/[*_`]/g, "").replace(/\s+/g, " ").trim().replace(/[.,;:]+$/, "");
    if (t.length < 2 || t.length > 30 || t.split(" ").length > 4) return;
    terms.add(t);
  };
  lines.forEach((line, i) => {
    if (!isSkills(sectionOf[i]) || /^#/.test(line)) return;
    const m = line.replace(/^\s*(?:[-*]|\d+\.)\s+/, "").match(/^([^:]{1,40}):\s*(.+)$/);
    if (!m || /core strength|soft skill/i.test(m[1])) return;
    m[2].split(/,|;/).forEach(addTerm);
  });
  lines.forEach((line, i) => {
    if (!isTarget(sectionOf[i]) || /^#/.test(line)) return;
    for (const b of Array.from(line.matchAll(/\*\*([^*\n]+)\*\*/g))) {
      // Only reuse AI-bolded terms that look technical (capital, digit or symbol).
      if (/[A-Z0-9+#./]/.test(b[1])) addTerm(b[1]);
    }
  });
  if (!terms.size) return md;

  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Longest first, so "AWS Lambda" wins over "AWS"; case-sensitive to avoid
  // bolding ordinary words ("go", "rest").
  const alt = Array.from(terms).sort((a, b) => b.length - a.length).map(esc).join("|");
  const termRe = new RegExp(`(?<![A-Za-z0-9])(?:${alt})(?![A-Za-z0-9])`, "g");
  // Pieces to leave untouched: bold, links, italics, code.
  const keepRe = /(\*\*[^*\n]+\*\*|\[[^\]]*\]\([^)]*\)|\*[^*\n]+\*|_[^_\n]+_|`[^`\n]+`)/;

  return lines
    .map((line, i) => {
      if (!isTarget(sectionOf[i]) || /^#/.test(line) || !line.trim()) return line;
      return line
        .split(keepRe)
        .map((part, j) => (j % 2 === 1 ? part : part.replace(termRe, (t) => `**${t}**`)))
        .join("");
    })
    .join("\n");
}

/**
 * Contact links the base resume (MD file) doesn't have are removed from the
 * generated contact line, e.g. no GitHub in the MD file -> no GitHub on the resume.
 */
function syncContactLinks(generated: string, base: string): string {
  const baseKinds = new Set(
    headerOf(base)
      .split("\n")
      .flatMap((l) => l.split("|"))
      .map((p) => classifyContactPart(p.trim()))
  );
  const dropKinds = (["github", "linkedin"] as const).filter((k) => !baseKinds.has(k));
  if (dropKinds.length === 0) return generated;

  const header = headerOf(generated);
  const cleaned = header
    .split("\n")
    .map((line) => {
      const parts = line.split("|").map((p) => p.trim());
      const kept = parts.filter((p) => {
        const k = classifyContactPart(p);
        return !(k && (dropKinds as readonly string[]).includes(k));
      });
      if (kept.length === parts.length) return line;
      return kept.filter(Boolean).join(" | ");
    })
    .join("\n");
  return cleaned + generated.slice(header.length);
}

/**
 * Project links: if the base resume (MD file) has a Projects section with links,
 * add a short Projects section to the generated resume with just one link line per
 * project (no bullets), e.g. "- [Brivano.io](https://brivano.io) – Real Estate
 * Intelligence Platform". A project's link is a Markdown link or URL in its part of
 * the base resume, or its name when the name is a web address (e.g. "Fieldcall.ai").
 * Placed before Education (or Languages, or at the end). Nothing changes when the
 * base resume has no project links or the generated resume already has a Projects section.
 */
function syncProjectLinks(generated: string, base: string): string {
  const PROJ = /projects?/i;
  const b = findSection(base, PROJ);
  if (!b || findSection(generated, PROJ)) return generated;

  const DOMAIN = /^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/i;
  const linkIn = (text: string): { label: string; url: string } | null => {
    const md = text.match(/\[([^\]]+)\]\(([^)\s]+)\)/);
    if (md) return { label: md[1].trim(), url: md[2].trim() };
    const bare = text.match(/\b(?:https?:\/\/|www\.)[^\s)|,]+/i);
    if (bare) return { label: bare[0].replace(/^https?:\/\//i, "").replace(/\/$/, ""), url: bare[0] };
    return null;
  };

  const lines: string[] = [];
  const body = base.slice(b[0], b[1]).split("\n").slice(1);
  // Group the section by "### Project" headings (a section without them is one group).
  const groups: string[][] = [];
  for (const line of body) {
    if (/^###\s+/.test(line) || groups.length === 0) groups.push([]);
    groups[groups.length - 1].push(line);
  }
  for (const g of groups) {
    const heading = /^###\s+/.test(g[0] ?? "") ? g[0].replace(/^###\s+/, "").replace(/[*_]/g, "").trim() : "";
    const [name, ...rest] = heading.split(/\s+[–—|-]\s+/);
    const subtitle = rest.join(" – ").trim();
    let link = linkIn(g.join("\n"));
    const plainName = (name ?? "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").trim();
    if (!link && DOMAIN.test(plainName)) link = { label: plainName, url: `https://${plainName.toLowerCase()}` };
    if (!link) continue;
    const label = plainName || link.label;
    lines.push(`- [${label}](${link.url})${subtitle ? ` – ${subtitle}` : ""}`);
  }
  if (!lines.length) return generated;

  // Match the generated resume's heading style (e.g. "## EDUCATION" → "## PROJECTS").
  const h2 = generated.match(/^##\s+(.+)$/gm) ?? [];
  const upper = h2.length > 0 && h2.every((h) => h.replace(/^##\s+/, "").replace(/[^A-Za-z]/g, "") === h.replace(/^##\s+/, "").replace(/[^A-Za-z]/g, "").toUpperCase());
  const section = `## ${upper ? "PROJECTS" : "Projects"}\n\n${lines.join("\n")}\n\n`;

  const before = findSection(generated, /education|academic/i) ?? findSection(generated, /^languages?$/i);
  if (before) return generated.slice(0, before[0]) + section + generated.slice(before[0]);
  return generated.replace(/\s*$/, "\n\n") + section.trimEnd() + "\n";
}

/**
 * Company links: if a job in the base resume (MD file) has a website (e.g. a line
 * "https://riftn.com/" under "**Riftn** | London, UK"), the same job in the generated
 * resume gets that link at the end of its "### Title | Dates" line, e.g.
 * "### Lead Software Engineer | Jan 2021 - Present | [riftn.com](https://riftn.com/)".
 * Jobs are matched by company name. Jobs without a link stay as generated.
 */
function syncCompanyLinks(generated: string, base: string): string {
  const EXP = /experience|employment|work history/i;
  const b = findSection(base, EXP);
  const g = findSection(generated, EXP);
  if (!b || !g) return generated;

  const URL_RE = /(?:\[[^\]]*\]\()?\b((?:https?:\/\/|www\.)[^\s)|,]+)\)?/i;
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const groupsOf = (lines: string[]) => {
    const out: { start: number; lines: string[] }[] = [];
    lines.forEach((line, i) => {
      if (/^###\s+/.test(line)) out.push({ start: i, lines: [] });
      if (out.length) out[out.length - 1].lines.push(line);
    });
    return out;
  };
  // Company name of a job: the bold line under the heading, or "| Company - Location" in it.
  const companyOf = (job: string[]): string => {
    for (const l of job.slice(1, 4)) {
      const m = l.trim().match(/^\*\*([^*]+)\*\*/);
      if (m) return m[1].trim();
    }
    const parts = job[0].replace(/^###\s+/, "").replace(/[*_]/g, "").split("|").map((p) => p.trim());
    return (parts[1] ?? "").split(/\s+[–—-]\s+/)[0].trim();
  };

  // Base jobs with a link in their header (heading + the next few lines, before the bullets).
  const links: { company: string; url: string }[] = [];
  for (const job of groupsOf(base.slice(b[0], b[1]).split("\n"))) {
    const header: string[] = [];
    for (const l of job.lines) {
      if (/^\s*[-*]\s+/.test(l)) break;
      header.push(l);
    }
    const m = header.join("\n").match(URL_RE);
    const company = companyOf(job.lines);
    if (m && norm(company).length >= 2) links.push({ company: norm(company), url: m[1] });
  }
  if (!links.length) return generated;

  const lines = generated.slice(g[0], g[1]).split("\n");
  const drop = new Set<number>();
  for (const job of groupsOf(lines)) {
    const company = norm(companyOf(job.lines));
    const headerText = norm(job.lines.slice(0, 4).join(" "));
    const hit =
      links.find((l) => l.company === company) ??
      links.find((l) => headerText.includes(l.company));
    if (!hit || URL_RE.test(lines[job.start])) continue;
    // A link line the AI copied under the heading would show twice: remove it.
    for (let k = 1; k < Math.min(job.lines.length, 4); k++) {
      const l = job.lines[k].trim();
      if (l && l.replace(URL_RE, "").trim() === "") drop.add(job.start + k);
    }
    const label = hit.url.replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/$/, "");
    lines[job.start] = `${lines[job.start].trimEnd()} | [${label}](${hit.url})`;
  }
  const section = lines.filter((_, i) => !drop.has(i)).join("\n");
  return generated.slice(0, g[0]) + section + generated.slice(g[1]);
}

function nameFromResume(md: string): string {
  const m = md.match(/^#\s+(.+)$/m);
  if (!m) return "";
  return m[1]
    .replace(/[*_`]/g, "")
    .trim()
    .toLowerCase()
    .replace(/(^|[\s'-])([^\s'-])/g, (_, sep: string, ch: string) => sep + ch.toUpperCase());
}

export default function Home() {
  // const [apiKey, setApiKey] = useState("");
  const [personName, setPersonName] = useState("");
  const [company, setCompany] = useState("");
  const [role, setRole] = useState("");
  const [prompt] = useState(DEFAULT_PROMPT);
  const [resume, setResume] = useState("");
  const [jobDescription, setJobDescription] = useState("");
  // "Fill from job link": the server reads the posting and fills company, role and JD.
  const [jobLink, setJobLink] = useState("");
  const [filling, setFilling] = useState(false);
  // Set when Fill found company, role and job description: generate as soon as the fields are updated.
  const [autoGenerate, setAutoGenerate] = useState(false);
  const [fillMsg, setFillMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [blockedLink, setBlockedLink] = useState("");
  const [templateId, setTemplateId] = useState<string>(RESUME_TEMPLATES[0].id);
  const template = getTemplate(templateId);
  const [docxStyle, setDocxStyle] =
    useState<DocxStyleConfig>(DEFAULT_DOCX_STYLE);

  /** Switch resume style: applies its page/font settings and remembers the choice. */
  function chooseTemplate(id: string) {
    const t = getTemplate(id);
    setTemplateId(t.id);
    setDocxStyle(t.style);
    try {
      localStorage.setItem(TEMPLATE_STORAGE_KEY, t.id);
    } catch {
      /* storage unavailable — choice just isn't remembered */
    }
  }

  // Restore the last chosen style (each profile/port remembers its own).
  useEffect(() => {
    try {
      const saved = localStorage.getItem(TEMPLATE_STORAGE_KEY);
      if (saved) {
        const t = getTemplate(saved);
        setTemplateId(t.id);
        setDocxStyle(t.style);
      }
    } catch {
      /* ignore */
    }
  }, []);
  // "Also create a cover letter" (on by default; remembered per browser).
  const [withCoverLetter, setWithCoverLetter] = useState(true);
  const [coverWarning, setCoverWarning] = useState<string | null>(null);
  useEffect(() => {
    try {
      if (localStorage.getItem(COVER_LETTER_STORAGE_KEY) === "off") setWithCoverLetter(false);
    } catch {
      /* ignore */
    }
  }, []);
  function toggleCoverLetter(on: boolean) {
    setWithCoverLetter(on);
    try {
      localStorage.setItem(COVER_LETTER_STORAGE_KEY, on ? "on" : "off");
    } catch {
      /* not remembered */
    }
  }
  const [loading, setLoading] = useState(false);
  const [loadingLabel, setLoadingLabel] = useState("Calling LLM…");
  const [error, setError] = useState<string | null>(null);
  const [savedPath, setSavedPath] = useState<string | null>(null);
  // The "Save to this PC" folder picker was removed: files always go to the browser's Downloads folder.
  const saveDir: SaveDirHandle | null = null;
  const [, setLastResponse] = useState<ChatResponse | null>(null);

  // Generated resume kept in memory for the Q&A panel until "New Resume".
  const [storedResume, setStoredResume] = useState<string>("");
  // Job the stored resume was generated for (company/role inputs are cleared after generating).
  const [storedJob, setStoredJob] = useState({ company: "", role: "", jd: "" });
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const [qaHistory, setQaHistory] = useState<{ q: string; a: string }[]>([]);
  const [question, setQuestion] = useState("");
  const [qaLoading, setQaLoading] = useState(false);
  const [qaError, setQaError] = useState<string | null>(null);

  // This profile's own application counts (today / yesterday, browser's local days).
  const [myCounts, setMyCounts] = useState<{ today: number; yesterday: number } | null>(null);
  const loadMyCounts = useCallback(async () => {
    try {
      const res = await fetch("/api/my-stats", { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      if (!Array.isArray(data?.times)) return;
      const now = new Date();
      const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      const yesterday = today - 24 * 60 * 60 * 1000;
      let t = 0;
      let y = 0;
      for (const iso of data.times as string[]) {
        const ms = Date.parse(iso);
        if (ms >= today) t++;
        else if (ms >= yesterday) y++;
      }
      setMyCounts({ today: t, yesterday: y });
    } catch {
      /* counts are informational; ignore failures */
    }
  }, []);
  useEffect(() => {
    loadMyCounts();
    const timer = setInterval(loadMyCounts, 60000);
    return () => clearInterval(timer);
  }, [loadMyCounts]);

  // Pre-fill the Resume field from show_resume.txt on the server.
  useEffect(() => {
    let cancelled = false;
    fetch("/api/resume")
      .then((res) => {
        // Session ended (e.g. password changed or profile archived): sign in again.
        if (res.status === 401) window.location.replace("/login");
        return res.json();
      })
      .then((data) => {
        if (!cancelled && typeof data?.content === "string" && data.content) {
          setResume(data.content);
          const name = nameFromResume(data.content);
          if (name) setPersonName(name);
        }
      })
      .catch(() => {
        /* keep field empty/editable on failure */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function fetchWithRetry(
    url: string,
    options: RequestInit,
    maxRetries = 3
  ): Promise<Response> {
    const retryableStatuses = [408, 429, 502, 503, 504];
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const res = await fetch(url, options);

        if (
          res.ok ||
          !retryableStatuses.includes(res.status) ||
          attempt === maxRetries
        ) {
          return res;
        }

        await res.text();
        lastError = new Error(`HTTP ${res.status}`);

        if (attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, attempt)));
        }
      } catch (err) {
        lastError = err instanceof Error ? err : new Error("Request failed");

        if (attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, attempt)));
        } else {
          throw lastError;
        }
      }
    }

    throw lastError ?? new Error("Request failed");
  }

  async function readStreamedChatResponse(
    res: Response,
    generatedFileName: string,
    styleConfig: DocxStyleConfig,
    folder: string,
    render: RenderOptions,
    writableDir: SaveDirHandle | null,
    coverLetterText: Promise<string> | null = null
  ): Promise<void> {
    const contentType = res.headers.get("content-type") ?? "";

    if (!contentType.includes("ndjson")) {
      const data = await res.json();
      setError(data.error ?? `Request failed (${res.status})`);
      return;
    }

    const reader = res.body?.getReader();

    if (!reader) {
      setError("No response body");
      return;
    }

    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";

    // Bullet rules for the first three roles (count, one-line vs two-line): roles that
    // break them are rewritten by short extra AI requests (not counted), started as
    // soon as each role is complete so they run alongside the main generation.
    const fixer = resume.trim() ? new BulletRuleFixer(jobDescription, askChat) : null;

    let donePayload: {
      reasoning_details?: unknown;
      role?: string;
      finish_reason?: string;
    } | null = null;

    try {
      while (true) {
        const { done, value } = await reader.read();

        if (done) break;

        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          const trimmed = line.trim();

          if (!trimmed) continue;

          let obj: {
            content?: string;
            done?: boolean;
            error?: string;
            reasoning_details?: unknown;
            role?: string;
            finish_reason?: string;
          };

          try {
            obj = JSON.parse(trimmed);
          } catch {
            continue;
          }

          if (obj.error) {
            setError(obj.error);
            return;
          }

          if (obj.content !== undefined) {
            content += obj.content;
            // Start checking each finished role's bullets while the rest is written.
            fixer?.feed(content);
          }

          if (obj.done) {
            donePayload = {
              reasoning_details: obj.reasoning_details,
              role: obj.role,
              finish_reason: obj.finish_reason,
            };
          }
        }
      }

      if (fixer && content.trim()) {
        setLoadingLabel("Checking bullets…");
        content = await fixer.finish(content);
      }
      setLoadingLabel("Saving PDF…");

      const data: ChatResponse = {
        // Languages section is copied from the base resume (MD file), and contact
        // links it doesn't have (e.g. GitHub) are removed.
        // Technical words are made bold in the Summary and Experience.
        // Project links from the base resume are added as a short Projects section.
        content: boldTechTerms(
          resume.trim()
            ? syncCompanyLinks(
              syncProjectLinks(syncContactLinks(syncLanguagesSection(content, resume), resume), resume),
              resume
            )
            : content
        ),
        ...donePayload,
      };

      setLastResponse(data);
      // Remember the generated resume for the Q&A panel.
      if (data.content?.trim()) {
        setStoredResume(data.content);
        setStoredJob({ company: company.trim(), role: role.trim(), jd: jobDescription.trim() });
        setQaHistory([]);
        setQaError(null);
      }

      // Cover letter (written in parallel with the resume). A failure here never blocks the resume.
      let coverPdf: Blob | null = null;
      if (coverLetterText) {
        setLoadingLabel("Saving cover letter…");
        try {
          const paragraphs = coverLetterParagraphs(await coverLetterText);
          if (paragraphs.length === 0) throw new Error("the AI returned no text");
          coverPdf = await docToPdfBlob(
            buildCoverLetterDoc(paragraphs, resumeHeader(resume, personName.trim()), {
              fontFamily: styleConfig.body.fontFamily,
              fontSizePt: styleConfig.body.fontSizePt,
              page: styleConfig.page,
            })
          );
        } catch (err) {
          setCoverWarning(
            `Cover letter not created (${err instanceof Error ? err.message : "failed"}). The resume was saved.`
          );
        }
      }

      const doc = buildDocFromResponse(data, styleConfig, render);
      const result = await saveResumeToPc(
        doc,
        personName,
        folder,
        generatedFileName,
        jobDescription,
        writableDir,
        coverPdf
      );
      setSavedPath(result.path);
      // Clear company/role so the next run starts fresh.
      setCompany("");
      setRole("");
      setJobLink("");
      setFillMsg(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Stream read failed");
    }
  }

  async function handleSubmit(e?: React.FormEvent) {
    e?.preventDefault();

    setError(null);
    setLastResponse(null);
    setSavedPath(null);
    setCoverWarning(null);

    if (!personName.trim()) {
      setError("Your name is required.");
      return;
    }
    if (!company.trim()) {
      setError("Company name is required.");
      return;
    }
    if (!role.trim()) {
      setError("Job role is required.");
      return;
    }

    const parts: string[] = [];

    if (prompt.trim()) parts.push(prompt.trim());
    if (template.promptAddendum) parts.push(template.promptAddendum);
    parts.push(
      `=== TARGET ROLE ===\n\nCompany: ${company.trim()}\nRole: ${role.trim()}`
    );
    if (resume.trim()) parts.push("=== RESUME ===\n\n" + resume.trim());
    if (jobDescription.trim()) {
      parts.push("=== JD (Job Description) ===\n\n" + jobDescription.trim());
    }

    const merged = parts.join("\n\n");

    if (!merged) return;

    // Ask for folder write access now, while this click still counts as a user gesture.
    let writableDir: SaveDirHandle | null = null;
    if (saveDir && (await ensureWriteAccess(saveDir))) writableDir = saveDir;

    setLoading(true);
    setLoadingLabel("Calling LLM…");

    const nameBase =
      personName
        .replace(INVALID_FILENAME_RE, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_BASE_LENGTH) || "resume";
    const generatedFileName = `${nameBase}.docx`;
    const folder = buildFolderName(company, role, nameBase);

    // Start the cover letter now so it is written while the resume streams.
    // (No file name is sent, so the server doesn't count it as an application.)
    let coverLetterText: Promise<string> | null = null;
    if (withCoverLetter && resume.trim()) {
      coverLetterText = askChat(coverLetterPrompt(resume, company.trim(), role.trim(), jobDescription));
      coverLetterText.catch(() => {}); // handled when awaited; avoid an unhandled rejection meanwhile
    }

    try {
      const res = await fetchWithRetry("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: merged,
          generatedFileName,
          // Used by the server to count this resume on the admin page.
          company: company.trim(),
          role: role.trim(),
          // Saved with the application on the admin page when a job link was used.
          link: jobLink.trim() || undefined,
        }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(data.error ?? `Request failed (${res.status})`);
        return;
      }

      await readStreamedChatResponse(
        res,
        generatedFileName,
        docxStyle,
        folder,
        template.render,
        writableDir,
        coverLetterText
      );
      loadMyCounts(); // the server counted this resume
    } catch (err) {
      setError(err instanceof Error ? err.message : "Request failed");
    } finally {
      setLoading(false);
    }
  }

  /** Stream a single message through /api/chat and return the full text. */
  async function askChat(message: string): Promise<string> {
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message }),
    });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      throw new Error(d?.error ?? `Request failed (${res.status})`);
    }
    const reader = res.body?.getReader();
    if (!reader) throw new Error("No response body");
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const t = line.trim();
        if (!t) continue;
        let obj: { content?: string; error?: string };
        try {
          obj = JSON.parse(t);
        } catch {
          continue;
        }
        if (obj.error) throw new Error(obj.error);
        if (obj.content) content += obj.content;
      }
    }
    return content;
  }

  async function handleAsk(e: React.FormEvent) {
    e.preventDefault();
    const q = question.trim();
    if (!q || !storedResume.trim() || qaLoading) return;

    setQaLoading(true);
    setQaError(null);

    const job = storedJob;
    const message = [
      "You are the job candidate whose resume is below, filling in the questions on a job application form.",
      job.company || job.role
        ? `You are applying for: ${job.role || "this role"}${job.company ? ` at ${job.company}` : ""}.`
        : "",
      "",
      "How to answer:",
      "- Answer each question in 1-2 short sentences, in the first person (I, my).",
      "- Use simple, everyday words, like a real person typing quickly. Plain and direct, a little casual is fine.",
      "- Base the facts on the resume (skills, years, companies, projects). Where it fits, connect them to this job and company.",
      "- Do not use AI-sounding words or phrases: leverage, passionate, spearheaded, delve, robust, seamless, cutting-edge, dynamic, synergy, \"I am excited to\", \"I am confident that\", \"proven track record\".",
      "- No bullet points, no bold, no markdown, no emojis, no em-dashes. Do not repeat the question.",
      "- For yes/no questions, start with \"Yes\" or \"No\" and give one short reason.",
      "- If the question asks for something the resume does not say (salary, notice period, start date, visa or work permit, address), write a natural short answer with a blank in square brackets for the candidate to fill in, e.g. \"My notice period is [X weeks].\"",
      "- If there are several questions (one per line), answer every one in order, formatted exactly as:",
      "  1. <answer>",
      "  2. <answer>",
      "",
      "=== RESUME ===",
      storedResume,
      job.jd ? "\n=== JOB DESCRIPTION ===\n" + job.jd : "",
      "",
      "=== QUESTION(S) ===",
      q,
    ]
      .filter((line) => line !== "")
      .join("\n");

    try {
      const answer = await askChat(message);
      setQaHistory((h) => [...h, { q, a: answer.trim() || "(no answer)" }]);
      setQuestion("");
    } catch (err) {
      setQaError(err instanceof Error ? err.message : "Request failed");
    } finally {
      setQaLoading(false);
    }
  }

  /** Copy an answer; falls back silently if the clipboard is unavailable. */
  async function copyAnswer(text: string, idx: number) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedIdx(idx);
      setTimeout(() => setCopiedIdx((c) => (c === idx ? null : c)), 1500);
    } catch {
      /* clipboard blocked: user can still select the text */
    }
  }

  async function logout() {
    await fetch("/api/logout", { method: "POST" }).catch(() => {});
    window.location.replace("/login");
  }

  function handleNewResume() {
    setStoredResume("");
    setStoredJob({ company: "", role: "", jd: "" });
    setQaHistory([]);
    setQuestion("");
    setQaError(null);
    setSavedPath(null);
    setError(null);
    setCoverWarning(null);
    setCompany("");
    setRole("");
    setJobDescription("");
    setJobLink("");
    setFillMsg(null);
  }

  async function handleFillFromLink() {
    const url = jobLink.trim();
    const pasted = jobDescription.trim();
    if ((!url && !pasted) || filling) return;
    setFilling(true);
    setFillMsg(null);
    const post = (payload: { url: string; text?: string }) =>
      fetch("/api/job-link", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }).then(async (res) => ({ res, data: await res.json().catch(() => ({})) }));
    try {
      // Read the link, unless it's empty or that site already refused automatic reading:
      // then analyze the page text the candidate pasted into the job description box.
      const useText = !url || (url === blockedLink && pasted.length > 0);
      let { res, data } = await post(useText ? { url, text: pasted } : { url });
      if (!res.ok && data.blocked) {
        setBlockedLink(url);
        if (pasted.length > 0) ({ res, data } = await post({ url, text: pasted }));
      }
      if (!res.ok) {
        setFillMsg({
          ok: false,
          text: data.blocked
            ? `${data.error} Click Open ↗, then on the job page press Ctrl+A and Ctrl+C, paste it into Job description below and click Fill again.`
            : data.error ?? `Could not read the link (${res.status})`,
        });
        return;
      }
      const missing: string[] = [];
      if (data.company) setCompany(data.company); else missing.push("company name");
      if (data.role) setRole(data.role); else missing.push("job role");
      if (data.jobDescription) setJobDescription(data.jobDescription); else missing.push("job description");
      if (missing.length) {
        setFillMsg({
          ok: false,
          text: `Filled what was found. Not found: ${missing.join(", ")}. Please type it in and click Generate.`,
        });
      } else {
        // Everything was found: generate the resume right away (see the effect below).
        setFillMsg({ ok: true, text: "Filled. Generating the resume…" });
        setAutoGenerate(true);
      }
    } catch {
      setFillMsg({ ok: false, text: "Could not reach the server. Try again." });
    } finally {
      setFilling(false);
    }
  }

  // Runs after a successful Fill, once React has applied the filled-in company, role and
  // job description, so handleSubmit sees the new values.
  useEffect(() => {
    if (!autoGenerate || filling || loading) return;
    setAutoGenerate(false);
    if (company.trim() && role.trim() && jobDescription.trim()) void handleSubmit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoGenerate, filling, loading, company, role, jobDescription]);

  return (
    <main
      style={{
        minHeight: "100vh",
        padding: "2rem",
        maxWidth: storedResume ? "80rem" : "42rem",
        margin: "0 auto",
        display: "flex",
        gap: "2rem",
        alignItems: "flex-start",
        flexWrap: "wrap",
      }}
    >
      <div style={{ flex: "1 1 30rem", minWidth: "min(100%, 22rem)", maxWidth: "42rem" }}>
      <h1
        style={{
          fontSize: "1.75rem",
          fontWeight: 600,
          marginBottom: "0.5rem",
          display: "flex",
          alignItems: "center",
          gap: "0.6rem",
        }}
      >
        {/* Same artwork as app/icon.svg (the browser-tab icon). */}
        <svg
          viewBox="0 0 64 64"
          width="36"
          height="36"
          aria-hidden="true"
          style={{ flexShrink: 0 }}
        >
          <defs>
            <linearGradient id="logo-g" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stopColor="#818cf8" />
              <stop offset="1" stopColor="#4f46e5" />
            </linearGradient>
          </defs>
          <rect width="64" height="64" rx="14" fill="url(#logo-g)" />
          <path
            d="M19 12h19l9 9v31a2 2 0 0 1-2 2H19a2 2 0 0 1-2-2V14a2 2 0 0 1 2-2z"
            fill="#ffffff"
          />
          <path d="M38 12v7a2 2 0 0 0 2 2h7z" fill="#c7d2fe" />
          <rect x="22" y="19" width="12" height="3.5" rx="1.75" fill="#4f46e5" />
          <rect x="22" y="28" width="20" height="2.5" rx="1.25" fill="#a5b4fc" />
          <rect x="22" y="34" width="20" height="2.5" rx="1.25" fill="#a5b4fc" />
          <rect x="22" y="40" width="14" height="2.5" rx="1.25" fill="#a5b4fc" />
          <path
            d="M13 17v37a4 4 0 0 0 4 4h28"
            fill="none"
            stroke="#ffffff"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeDasharray="3.5 3"
          />
        </svg>
        Resume Tailor
        <button
          type="button"
          onClick={logout}
          title="Sign out of this profile"
          style={{ ...smallButtonStyle, marginLeft: "auto", fontSize: "0.85rem", fontWeight: 400 }}
        >
          Log out
        </button>
      </h1>

      {/* Your applications: today / yesterday */}
      <div style={{ display: "flex", gap: "0.75rem", margin: "0.75rem 0 1.5rem" }}>
        {([
          ["Today", myCounts?.today],
          ["Yesterday", myCounts?.yesterday],
        ] as const).map(([label, value]) => (
          <div
            key={label}
            style={{
              flex: 1,
              background: "var(--surface)",
              border: "1px solid var(--border, #2c2c34)",
              borderRadius: 10,
              padding: "0.65rem 0.9rem",
            }}
          >
            <div style={{ color: "var(--muted)", fontSize: "0.8rem" }}>{label}</div>
            <div style={{ fontSize: "1.6rem", fontWeight: 700, fontVariantNumeric: "tabular-nums", lineHeight: 1.2 }}>
              {value ?? "–"}
            </div>
          </div>
        ))}
      </div>

      <form onSubmit={handleSubmit} noValidate>

        <label style={{ display: "block", marginBottom: "1rem" }}>
          <span
            style={{
              display: "block",
              marginBottom: "0.25rem",
              fontWeight: 500,
            }}
          >
            Your name
          </span>
          <input
            type="text"
            value={personName}
            onChange={(e) => setPersonName(e.target.value)}
            placeholder="Taken from the resume's # heading"
            disabled={loading}
            required
            style={inputStyle}
          />
        </label>

        <div style={{ marginBottom: "1rem" }}>
          <label htmlFor="job-link" style={{ display: "block", marginBottom: "0.25rem", fontWeight: 500 }}>
            Job link <span style={{ color: "var(--muted)", fontWeight: 400 }}>(optional)</span>
          </label>
          <div style={{ display: "flex", gap: "0.5rem" }}>
            <input
              id="job-link"
              type="url"
              value={jobLink}
              onChange={(e) => setJobLink(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleFillFromLink();
                }
              }}
              placeholder="Paste the job posting link, then click Fill"
              disabled={loading || filling}
              style={{ ...inputStyle, flex: 1, minWidth: 0 }}
            />
            <button
              type="button"
              onClick={handleFillFromLink}
              disabled={loading || filling || (!jobLink.trim() && !jobDescription.trim())}
              style={{
                padding: "0.6rem 1.25rem",
                background: loading || filling || (!jobLink.trim() && !jobDescription.trim()) ? "var(--border)" : "var(--accent)",
                color: "white",
                border: "none",
                borderRadius: "8px",
                fontWeight: 500,
                whiteSpace: "nowrap",
                cursor: loading || filling || (!jobLink.trim() && !jobDescription.trim()) ? "default" : "pointer",
              }}
            >
              {filling ? "Reading…" : "Fill"}
            </button>
            <button
              type="button"
              title="Open the job page in a new browser tab"
              onClick={() => {
                let url = jobLink.trim();
                if (!/^https?:\/\//i.test(url)) url = "https://" + url;
                try {
                  const u = new URL(url);
                  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error();
                  window.open(u.toString(), "_blank", "noopener,noreferrer");
                } catch {
                  setFillMsg({ ok: false, text: "That doesn't look like a link." });
                }
              }}
              disabled={!jobLink.trim()}
              style={{
                padding: "0.6rem 1.1rem",
                background: "transparent",
                color: jobLink.trim() ? "var(--text)" : "var(--muted)",
                border: "1px solid var(--border)",
                borderRadius: "8px",
                fontWeight: 500,
                whiteSpace: "nowrap",
                cursor: jobLink.trim() ? "pointer" : "default",
              }}
            >
              Open ↗
            </button>
          </div>
          {fillMsg && (
            <p
              role="status"
              style={{
                margin: "0.35rem 0 0",
                fontSize: "0.85rem",
                color: fillMsg.ok ? "var(--muted)" : "#e66767",
              }}
            >
              {fillMsg.text}
            </p>
          )}
        </div>

        <div
          style={{
            display: "flex",
            gap: "1rem",
            marginBottom: "1rem",
            flexWrap: "wrap",
          }}
        >
          <label style={{ flex: 1, minWidth: "12rem" }}>
            <span
              style={{
                display: "block",
                marginBottom: "0.25rem",
                fontWeight: 500,
              }}
            >
              Company name
            </span>
            <input
              type="text"
              value={company}
              onChange={(e) => setCompany(e.target.value)}
              placeholder="e.g. Tempus AI"
              disabled={loading}
              required
              style={inputStyle}
            />
          </label>

          <label style={{ flex: 1, minWidth: "12rem" }}>
            <span
              style={{
                display: "block",
                marginBottom: "0.25rem",
                fontWeight: 500,
              }}
            >
              Job role
            </span>
            <input
              type="text"
              value={role}
              onChange={(e) => setRole(e.target.value)}
              placeholder="e.g. Lead Engineer"
              disabled={loading}
              required
              style={inputStyle}
            />
          </label>
        </div>

        {/* Prompt and base resume are hidden from the UI; they are still used for generation. */}

        <label
          style={{
            display: "block",
            marginBottom: "0.25rem",
            fontWeight: 500,
          }}
        >
          Job description
        </label>

        <textarea
          value={jobDescription}
          onChange={(e) => setJobDescription(e.target.value)}
          placeholder="Paste job description here... (or paste the whole job page and click Fill to sort it out)"
          disabled={loading}
          style={{ ...textareaStyle, minHeight: "140px" }}
        />

        <label
          style={{
            display: "block",
            marginTop: "1rem",
            marginBottom: "0.25rem",
            fontWeight: 500,
          }}
        >
          Resume style
        </label>
        <select
          value={templateId}
          onChange={(e) => chooseTemplate(e.target.value)}
          disabled={loading}
          style={inputStyle}
        >
          {RESUME_TEMPLATES.map((t) => (
            <option key={t.id} value={t.id}>
              {t.label} — {t.description}
            </option>
          ))}
        </select>

        <details style={{ marginTop: "1rem", marginBottom: "0.5rem" }}>
          <summary style={{ cursor: "pointer", fontWeight: 500 }}>
            DOCX styling (fine-tune the selected style)
          </summary>

          <div
            style={{
              marginTop: "0.75rem",
              display: "flex",
              flexDirection: "column",
              gap: "1rem",
              padding: "0.5rem 0",
            }}
          >
            <fieldset
              style={{
                border: "1px solid var(--border)",
                borderRadius: "6px",
                padding: "0.75rem",
              }}
            >
              <legend style={{ fontWeight: 500 }}>Page layout</legend>

              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(2, 1fr)",
                  gap: "0.5rem 1rem",
                }}
              >
                <label>
                  Top (in){" "}
                  <input
                    type="number"
                    min={0}
                    step="any"
                    value={docxStyle.page.marginTopIn}
                    onChange={(e) =>
                      setDocxStyle((s) => ({
                        ...s,
                        page: {
                          ...s.page,
                          marginTopIn: Number(e.target.value) || 0,
                        },
                      }))
                    }
                    style={{ width: "4rem", marginLeft: "0.25rem" }}
                  />
                </label>

                <label>
                  Right (in){" "}
                  <input
                    type="number"
                    min={0}
                    step="any"
                    value={docxStyle.page.marginRightIn}
                    onChange={(e) =>
                      setDocxStyle((s) => ({
                        ...s,
                        page: {
                          ...s.page,
                          marginRightIn: Number(e.target.value) || 0,
                        },
                      }))
                    }
                    style={{ width: "4rem", marginLeft: "0.25rem" }}
                  />
                </label>

                <label>
                  Bottom (in){" "}
                  <input
                    type="number"
                    min={0}
                    step="any"
                    value={docxStyle.page.marginBottomIn}
                    onChange={(e) =>
                      setDocxStyle((s) => ({
                        ...s,
                        page: {
                          ...s.page,
                          marginBottomIn: Number(e.target.value) || 0,
                        },
                      }))
                    }
                    style={{ width: "4rem", marginLeft: "0.25rem" }}
                  />
                </label>

                <label>
                  Left (in){" "}
                  <input
                    type="number"
                    min={0}
                    step="any"
                    value={docxStyle.page.marginLeftIn}
                    onChange={(e) =>
                      setDocxStyle((s) => ({
                        ...s,
                        page: {
                          ...s.page,
                          marginLeftIn: Number(e.target.value) || 0,
                        },
                      }))
                    }
                    style={{ width: "4rem", marginLeft: "0.25rem" }}
                  />
                </label>

                <label>
                  Header (in){" "}
                  <input
                    type="number"
                    min={0}
                    step="any"
                    value={docxStyle.page.marginHeaderIn}
                    onChange={(e) =>
                      setDocxStyle((s) => ({
                        ...s,
                        page: {
                          ...s.page,
                          marginHeaderIn: Number(e.target.value) || 0,
                        },
                      }))
                    }
                    style={{ width: "4rem", marginLeft: "0.25rem" }}
                  />
                </label>

                <label>
                  Footer (in){" "}
                  <input
                    type="number"
                    min={0}
                    step="any"
                    value={docxStyle.page.marginFooterIn}
                    onChange={(e) =>
                      setDocxStyle((s) => ({
                        ...s,
                        page: {
                          ...s.page,
                          marginFooterIn: Number(e.target.value) || 0,
                        },
                      }))
                    }
                    style={{ width: "4rem", marginLeft: "0.25rem" }}
                  />
                </label>

                <label>
                  Orientation{" "}
                  <select
                    value={docxStyle.page.orientation}
                    onChange={(e) =>
                      setDocxStyle((s) => ({
                        ...s,
                        page: {
                          ...s.page,
                          orientation: e.target.value as
                            | "portrait"
                            | "landscape",
                        },
                      }))
                    }
                    style={{ marginLeft: "0.25rem" }}
                  >
                    <option value="portrait">Portrait</option>
                    <option value="landscape">Landscape</option>
                  </select>
                </label>
              </div>
            </fieldset>

            <fieldset
              style={{
                border: "1px solid var(--border)",
                borderRadius: "6px",
                padding: "0.75rem",
              }}
            >
              <legend style={{ fontWeight: 500 }}>Body text</legend>

              <div style={{ display: "flex", gap: "1rem", flexWrap: "wrap" }}>
                <label>
                  Font size (pt){" "}
                  <input
                    type="number"
                    step="any"
                    min={6}
                    max={72}
                    value={docxStyle.body.fontSizePt}
                    onChange={(e) =>
                      setDocxStyle((s) => ({
                        ...s,
                        body: {
                          ...s.body,
                          fontSizePt: Number(e.target.value) || 11,
                        },
                      }))
                    }
                    style={{ width: "3rem", marginLeft: "0.25rem" }}
                  />
                </label>

                <label>
                  Font{" "}
                  <input
                    type="text"
                    value={docxStyle.body.fontFamily}
                    onChange={(e) =>
                      setDocxStyle((s) => ({
                        ...s,
                        body: {
                          ...s.body,
                          fontFamily: e.target.value || "Calibri",
                        },
                      }))
                    }
                    style={{ width: "8rem", marginLeft: "0.25rem" }}
                  />
                </label>

                <label>
                  Alignment{" "}
                  <select
                    value={docxStyle.body.alignment}
                    onChange={(e) =>
                      setDocxStyle((s) => ({
                        ...s,
                        body: {
                          ...s.body,
                          alignment: e.target.value as DocxStyleConfig["body"]["alignment"],
                        },
                      }))
                    }
                    style={{ marginLeft: "0.25rem" }}
                  >
                    <option value="left">Left</option>
                    <option value="center">Center</option>
                    <option value="right">Right</option>
                    <option value="both">Justified</option>
                  </select>
                </label>
              </div>
            </fieldset>

            {(
              [
                [1, "heading1" as const],
                [2, "heading2" as const],
                [3, "heading3" as const],
                [4, "heading4" as const],
                [5, "heading5" as const],
                [6, "heading6" as const],
              ] as const
            ).map(([n, key]) => {
              const h = docxStyle[key];

              return (
                <fieldset
                  key={n}
                  style={{
                    border: "1px solid var(--border)",
                    borderRadius: "6px",
                    padding: "0.75rem",
                  }}
                >
                  <legend style={{ fontWeight: 500 }}>Heading {n}</legend>

                  <div
                    style={{
                      display: "flex",
                      flexWrap: "wrap",
                      gap: "0.5rem 1rem",
                      alignItems: "center",
                    }}
                  >
                    <label>
                      Size (pt){" "}
                      <input
                        type="number"
                        step="any"
                        min={6}
                        max={72}
                        value={h.fontSizePt}
                        onChange={(e) =>
                          setDocxStyle((s) => ({
                            ...s,
                            [key]: {
                              ...s[key],
                              fontSizePt: Number(e.target.value) || 11,
                            },
                          }))
                        }
                        style={{ width: "3rem", marginLeft: "0.25rem" }}
                      />
                    </label>

                    <label>
                      Font{" "}
                      <input
                        type="text"
                        value={h.fontFamily}
                        onChange={(e) =>
                          setDocxStyle((s) => ({
                            ...s,
                            [key]: {
                              ...s[key],
                              fontFamily: e.target.value || "Calibri",
                            },
                          }))
                        }
                        style={{ width: "7rem", marginLeft: "0.25rem" }}
                      />
                    </label>

                    <label>
                      <input
                        type="checkbox"
                        checked={h.bold}
                        onChange={(e) =>
                          setDocxStyle((s) => ({
                            ...s,
                            [key]: {
                              ...s[key],
                              bold: e.target.checked,
                            },
                          }))
                        }
                      />{" "}
                      Bold
                    </label>

                    <label>
                      Before (pt){" "}
                      <input
                        type="number"
                        step="any"
                        min={0}
                        value={h.spacingBeforePt}
                        onChange={(e) =>
                          setDocxStyle((s) => ({
                            ...s,
                            [key]: {
                              ...s[key],
                              spacingBeforePt: Number(e.target.value) || 0,
                            },
                          }))
                        }
                        style={{ width: "3rem", marginLeft: "0.25rem" }}
                      />
                    </label>

                    <label>
                      After (pt){" "}
                      <input
                        type="number"
                        step="any"
                        min={0}
                        value={h.spacingAfterPt}
                        onChange={(e) =>
                          setDocxStyle((s) => ({
                            ...s,
                            [key]: {
                              ...s[key],
                              spacingAfterPt: Number(e.target.value) || 0,
                            },
                          }))
                        }
                        style={{ width: "3rem", marginLeft: "0.25rem" }}
                      />
                    </label>

                    {n === 1 && "alignment" in h && (
                      <label>
                        Alignment{" "}
                        <select
                          value={docxStyle.heading1.alignment}
                          onChange={(e) =>
                            setDocxStyle((s) => ({
                              ...s,
                              heading1: {
                                ...s.heading1,
                                alignment: e.target.value as DocxStyleConfig["heading1"]["alignment"],
                              },
                            }))
                          }
                          style={{ marginLeft: "0.25rem" }}
                        >
                          <option value="left">Left</option>
                          <option value="center">Center</option>
                          <option value="right">Right</option>
                          <option value="both">Justified</option>
                        </select>
                      </label>
                    )}

                    {n === 2 && "underline" in h && (
                      <label>
                        <input
                          type="checkbox"
                          checked={docxStyle.heading2.underline}
                          onChange={(e) =>
                            setDocxStyle((s) => ({
                              ...s,
                              heading2: {
                                ...s.heading2,
                                underline: e.target.checked,
                              },
                            }))
                          }
                        />{" "}
                        Underline
                      </label>
                    )}
                  </div>
                </fieldset>
              );
            })}

            <button
              type="button"
              onClick={() => setDocxStyle(template.style)}
              style={{
                alignSelf: "start",
                padding: "0.35rem 0.75rem",
                fontSize: "0.9rem",
              }}
            >
              Reset to default
            </button>
          </div>
        </details>

        <button
          type="submit"
          disabled={
            loading || !personName.trim() || !company.trim() || !role.trim()
          }
          style={{
            marginTop: "0.5rem",
            padding: "0.6rem 1.25rem",
            background:
              loading || !personName.trim() || !company.trim() || !role.trim()
                ? "var(--border)"
                : "var(--accent)",
            color: "white",
            border: "none",
            borderRadius: "8px",
            fontWeight: 500,
          }}
        >
          {loading ? loadingLabel : withCoverLetter ? "Generate & save PDFs" : "Generate & save PDF"}
        </button>
        <label
          style={{ display: "flex", alignItems: "center", gap: "0.5rem", marginTop: "0.6rem", fontSize: "0.9rem", cursor: "pointer" }}
        >
          <input
            type="checkbox"
            checked={withCoverLetter}
            onChange={(e) => toggleCoverLetter(e.target.checked)}
            disabled={loading}
          />
          Also create a cover letter (PDF)
        </label>
      </form>

      {coverWarning && (
        <p role="status" style={{ marginTop: "1rem", color: "#fbbf24", fontSize: "0.9rem" }}>
          {coverWarning}
        </p>
      )}

      {error && (
        <p
          role="alert"
          style={{
            marginTop: "1rem",
            color: "#f87171",
            fontSize: "0.9rem",
          }}
        >
          {error}
        </p>
      )}

      {savedPath && (
        <p
          style={{
            marginTop: "1rem",
            color: "#34d399",
            fontSize: "0.9rem",
            wordBreak: "break-all",
          }}
        >
          Saved to: {savedPath}
        </p>
      )}
      </div>

      {storedResume && (
        <aside
          style={{
            flex: "1 1 26rem",
            minWidth: "min(100%, 22rem)",
            position: "sticky",
            top: "2rem",
            background: "var(--surface)",
            border: "1px solid var(--border)",
            borderRadius: "12px",
            padding: "1.25rem 1.5rem",
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              marginBottom: "0.5rem",
              gap: "1rem",
            }}
          >
            <h2 style={{ fontSize: "1.25rem", fontWeight: 600 }}>
              Application questions
            </h2>
            <button
              type="button"
              onClick={handleNewResume}
              style={{
                padding: "0.4rem 0.9rem",
                background: "var(--surface)",
                color: "var(--text)",
                border: "1px solid var(--border)",
                borderRadius: "8px",
                fontSize: "0.85rem",
              }}
            >
              New Resume
            </button>
          </div>

          <p style={{ color: "var(--muted)", fontSize: "0.85rem", marginBottom: "1rem" }}>
            Paste the questions from the job application (one per line) and get short,
            natural answers based on this resume
            {storedJob.company ? ` and the ${storedJob.company} job` : ""}. Click{" "}
            <strong>New Resume</strong> to start over.
          </p>

          {qaHistory.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: "1rem", marginBottom: "1rem" }}>
              {qaHistory.map((item, idx) => (
                <div key={idx}>
                  <p style={{ fontWeight: 600, marginBottom: "0.25rem", whiteSpace: "pre-wrap" }}>
                    Q: {item.q}
                  </p>
                  <p style={{ color: "var(--text)", whiteSpace: "pre-wrap" }}>{item.a}</p>
                  <button
                    type="button"
                    onClick={() => copyAnswer(item.a, idx)}
                    style={{
                      marginTop: "0.35rem",
                      padding: "0.2rem 0.6rem",
                      fontSize: "0.8rem",
                      background: "transparent",
                      color: "var(--muted)",
                      border: "1px solid var(--border)",
                      borderRadius: "6px",
                    }}
                  >
                    {copiedIdx === idx ? "Copied" : "Copy"}
                  </button>
                </div>
              ))}
            </div>
          )}

          <form onSubmit={handleAsk} style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
            <textarea
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={(e) => {
                // Ctrl+Enter (or Cmd+Enter) sends; plain Enter adds a new line.
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  e.currentTarget.form?.requestSubmit();
                }
              }}
              placeholder={"e.g.\nWhy do you want to work here?\nHow many years of experience do you have with AWS?\nWhat is your notice period?"}
              disabled={qaLoading}
              rows={4}
              style={{ ...inputStyle, flex: "1 1 100%", minWidth: "16rem", resize: "vertical" }}
            />
            <button
              type="submit"
              disabled={qaLoading || !question.trim()}
              style={{
                padding: "0.6rem 1.25rem",
                background: qaLoading || !question.trim() ? "var(--border)" : "var(--accent)",
                color: "white",
                border: "none",
                borderRadius: "8px",
                fontWeight: 500,
              }}
            >
              {qaLoading ? "Writing answers…" : "Get answers (Ctrl+Enter)"}
            </button>
          </form>

          {qaError && (
            <p role="alert" style={{ marginTop: "0.75rem", color: "#f87171", fontSize: "0.9rem" }}>
              {qaError}
            </p>
          )}
        </aside>
      )}

    </main>
  );
}