import {
  childElements,
  directText,
  firstChildElement,
  parseXml,
  type XmlElement,
} from '@finaler-draft/xml-parse';
import {
  type OoxmlDocumentContext,
  type OoxmlIndent,
  type OoxmlJustification,
  type OoxmlParagraph,
  type OoxmlParagraphProperties,
  type OoxmlRun,
  type OoxmlRunFont,
  type OoxmlStyle,
  type OoxmlTabStop,
} from './ooxmlModel.js';

/**
 * Turns the three WordprocessingML parts into the model `measureLeadingOffset` and `clusterIndents`
 * consume.
 *
 * This layer is deliberately dumb: it reads what the XML says and records it, making no decisions
 * about what any of it means. Every judgement -- which mechanism contributed, whether a measurement
 * is exact, which positions a document uses -- happens above it, where there is room to explain
 * itself. Two consequences worth stating, because both were learned from real documents rather than
 * reasoned out in advance:
 *
 * 1. **The run font is read from `w:docDefaults/w:rPrDefault`, not only from runs.** In all five
 *    samples inspected, *no run carried `w:rFonts` at all* -- face and size lived once, in the
 *    defaults. A parser that only reads runs hands the layer above `undefined` and makes every
 *    space-indented document measure approximately and wrongly.
 * 2. **Table nesting is tracked while walking.** `w:ind` inside a cell is measured from the cell's
 *    content edge, so a cell paragraph's offset is not comparable with a body paragraph's. The depth
 *    travels with the paragraph so the clusterer can exclude it.
 *
 * Both spellings of every attribute are accepted -- `w:left`/`w:start`, `w:right`/`w:end` -- because
 * transitional and strict conformance differ there and a document written strictly would otherwise
 * read as having no indentation whatsoever.
 */

/** `w:val` on a child element, the shape most WordprocessingML settings take. */
function childValue(parent: XmlElement, tag: string): string | undefined {
  return firstChildElement(parent, tag)?.attrs['w:val'];
}

/** A `w:val` that is a measurement. Non-numeric values are ignored rather than becoming `NaN`. */
function numericChildValue(parent: XmlElement, tag: string): number | undefined {
  const raw = childValue(parent, tag);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

function numericAttribute(element: XmlElement, ...names: readonly string[]): number | undefined {
  for (const name of names) {
    const raw = element.attrs[name];
    if (raw === undefined) continue;
    const value = Number(raw);
    if (Number.isFinite(value)) return value;
  }
  return undefined;
}

/**
 * `w:ind`. Returns `undefined` when the element is absent *or* carries none of the four attributes,
 * so "no indentation specified here" stays distinct from "specified as zero" -- a distinction the
 * layer above depends on, and one that real documents exercise constantly (`w:firstLine="0"`
 * appears throughout the Word samples).
 */
function readIndent(properties: XmlElement | undefined): OoxmlIndent | undefined {
  if (!properties) return undefined;
  const element = firstChildElement(properties, 'w:ind');
  if (!element) return undefined;
  const indent: OoxmlIndent = {
    firstLineTwips: numericAttribute(element, 'w:firstLine', 'w:firstLineChars'),
    hangingTwips: numericAttribute(element, 'w:hanging', 'w:hangingChars'),
    leftTwips: numericAttribute(element, 'w:left', 'w:start'),
    rightTwips: numericAttribute(element, 'w:right', 'w:end'),
  };
  const specified =
    indent.firstLineTwips !== undefined ||
    indent.hangingTwips !== undefined ||
    indent.leftTwips !== undefined ||
    indent.rightTwips !== undefined;
  return specified ? indent : undefined;
}

const JUSTIFICATIONS: readonly string[] = [
  'left',
  'start',
  'center',
  'right',
  'end',
  'both',
  'distribute',
];

function readJustification(properties: XmlElement | undefined): OoxmlJustification | undefined {
  if (!properties) return undefined;
  const value = childValue(properties, 'w:jc');
  // An unrecognized value is dropped rather than coerced: a future or vendor-specific alignment
  // should fall back to "unspecified", which the layer above treats as left.
  return value !== undefined && JUSTIFICATIONS.includes(value)
    ? (value as OoxmlJustification)
    : undefined;
}

const TAB_ALIGNMENTS: readonly string[] = [
  'left',
  'start',
  'center',
  'right',
  'end',
  'decimal',
  'bar',
  'clear',
];

function readTabStops(properties: XmlElement | undefined): readonly OoxmlTabStop[] | undefined {
  if (!properties) return undefined;
  const tabs = firstChildElement(properties, 'w:tabs');
  if (!tabs) return undefined;
  const stops: OoxmlTabStop[] = [];
  for (const stop of childElements(tabs)) {
    if (stop.tag !== 'w:tab') continue;
    const position = numericAttribute(stop, 'w:pos');
    const alignment = stop.attrs['w:val'];
    // A stop with no position cannot be advanced to, and one with an unknown alignment cannot be
    // reasoned about; both are skipped rather than guessed at.
    if (position === undefined || alignment === undefined) continue;
    if (!TAB_ALIGNMENTS.includes(alignment)) continue;
    stops.push({ alignment: alignment as OoxmlTabStop['alignment'], positionTwips: position });
  }
  return stops.length > 0 ? stops : undefined;
}

/** `w:rPr` -> face and size. */
function readRunFont(runProperties: XmlElement | undefined): OoxmlRunFont | undefined {
  if (!runProperties) return undefined;
  const fonts = firstChildElement(runProperties, 'w:rFonts');
  const ascii = fonts?.attrs['w:ascii'] ?? fonts?.attrs['w:hAnsi'];
  const halfPoints = numericChildValue(runProperties, 'w:sz');
  if (ascii === undefined && halfPoints === undefined) return undefined;
  return { ascii, halfPoints };
}

function readParagraphProperties(paragraph: XmlElement): OoxmlParagraphProperties {
  const properties = firstChildElement(paragraph, 'w:pPr');
  return {
    indent: readIndent(properties),
    justification: readJustification(properties),
    styleId: properties ? childValue(properties, 'w:pStyle') : undefined,
    tabStops: readTabStops(properties),
  };
}

/**
 * The runs of one paragraph, flattened in document order.
 *
 * `w:t` text is taken verbatim, **including leading spaces**. Word only preserves those when the
 * element carries `xml:space="preserve"`, and when it does they are the writer's indentation -- so
 * stripping them here would silently erase the entire spaces mechanism. (The XML reader has already
 * resolved entities, so no unescaping happens here.)
 *
 * Hyperlinks and other run containers are walked into rather than skipped: a `w:hyperlink` holds
 * ordinary `w:r` children, and ignoring the wrapper would drop their text.
 */
function readRuns(paragraph: XmlElement): readonly OoxmlRun[] {
  const runs: OoxmlRun[] = [];

  const visit = (element: XmlElement): void => {
    for (const child of childElements(element)) {
      switch (child.tag) {
        case 'w:r': {
          const font = readRunFont(firstChildElement(child, 'w:rPr'));
          for (const piece of childElements(child)) {
            if (piece.tag === 'w:t') {
              // `directText` joins the element's own text nodes verbatim, which is exactly right
              // here: leading spaces inside `w:t` are the writer's indentation when Word has
              // marked the element `xml:space="preserve"`, and trimming would erase the entire
              // spaces mechanism.
              runs.push({ ...font, kind: 'text', text: directText(piece) });
            } else if (piece.tag === 'w:tab') {
              runs.push({ kind: 'tab' });
            } else if (piece.tag === 'w:br' || piece.tag === 'w:cr') {
              runs.push({ kind: 'break' });
            }
          }
          break;
        }
        case 'w:hyperlink':
        case 'w:smartTag':
        case 'w:sdtContent':
        case 'w:ins':
          visit(child);
          break;
        default:
          break;
      }
    }
  };

  visit(paragraph);
  return runs;
}

/**
 * Walks the body depth-first, emitting paragraphs in reading order and carrying the enclosing
 * `w:tbl` depth with each one.
 *
 * Depth is counted rather than flagged so a nested table (a table inside a cell) is still correctly
 * marked as not-body, rather than a boolean being flipped back on the way out of the inner one.
 */
function readParagraphs(root: XmlElement): readonly OoxmlParagraph[] {
  const paragraphs: OoxmlParagraph[] = [];

  const visit = (element: XmlElement, tableDepth: number): void => {
    for (const child of childElements(element)) {
      if (child.tag === 'w:p') {
        const properties = readParagraphProperties(child);
        const pPr = firstChildElement(child, 'w:pPr');
        paragraphs.push({
          hasNumbering: pPr ? firstChildElement(pPr, 'w:numPr') !== undefined : false,
          properties,
          runs: readRuns(child),
          tableNesting: tableDepth,
        });
        continue;
      }
      visit(child, child.tag === 'w:tbl' ? tableDepth + 1 : tableDepth);
    }
  };

  visit(root, 0);
  return paragraphs;
}

function readStyles(stylesXml: string | undefined): {
  readonly styles: Map<string, OoxmlStyle>;
  readonly documentDefaults: OoxmlDocumentContext['documentDefaults'];
} {
  const styles = new Map<string, OoxmlStyle>();
  if (stylesXml === undefined) return { documentDefaults: undefined, styles };

  const root = parseXml(stylesXml);

  const docDefaults = firstChildElement(root, 'w:docDefaults');
  const paragraphDefault = docDefaults
    ? firstChildElement(firstChildElement(docDefaults, 'w:pPrDefault') ?? docDefaults, 'w:pPr')
    : undefined;
  const runDefault = docDefaults
    ? firstChildElement(firstChildElement(docDefaults, 'w:rPrDefault') ?? docDefaults, 'w:rPr')
    : undefined;
  const documentDefaults = docDefaults
    ? {
        indent: readIndent(paragraphDefault),
        justification: readJustification(paragraphDefault),
        runFont: readRunFont(runDefault),
        tabStops: readTabStops(paragraphDefault),
      }
    : undefined;

  for (const style of childElements(root)) {
    if (style.tag !== 'w:style') continue;
    const styleId = style.attrs['w:styleId'];
    if (styleId === undefined) continue;
    const pPr = firstChildElement(style, 'w:pPr');
    styles.set(styleId, {
      basedOn: childValue(style, 'w:basedOn'),
      displayName: childValue(style, 'w:name'),
      indent: readIndent(pPr),
      justification: readJustification(pPr),
      runFont: readRunFont(firstChildElement(style, 'w:rPr')),
      styleId,
      tabStops: readTabStops(pPr),
    });
  }

  return { documentDefaults, styles };
}

function readDefaultTabStop(settingsXml: string | undefined): number | undefined {
  if (settingsXml === undefined) return undefined;
  const root = parseXml(settingsXml);
  const value = numericAttribute(
    firstChildElement(root, 'w:defaultTabStop') ?? ({ attrs: {} } as unknown as XmlElement),
    'w:val',
  );
  return value;
}

export interface ParsedDocx {
  readonly paragraphs: readonly OoxmlParagraph[];
  readonly context: OoxmlDocumentContext;
}

export function parseOoxml(parts: {
  readonly document: string;
  readonly styles: string | undefined;
  readonly settings: string | undefined;
}): ParsedDocx {
  const documentRoot = parseXml(parts.document);
  const body = firstChildElement(documentRoot, 'w:body') ?? documentRoot;
  const { documentDefaults, styles } = readStyles(parts.styles);
  return {
    context: {
      defaultTabStopTwips: readDefaultTabStop(parts.settings),
      documentDefaults,
      styles,
    },
    paragraphs: readParagraphs(body),
  };
}
