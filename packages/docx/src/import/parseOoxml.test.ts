import { describe, expect, it } from 'vitest';
import { parseOoxml } from './parseOoxml.js';

/**
 * Every XML fragment here is shaped after a real document. The five samples inspected while
 * building this layer are the source of the awkward cases -- the font living only in
 * `w:docDefaults`, dual dialogue as a table, `w:firstLine="0"` written explicitly, a missing
 * `word/settings.xml` -- because each of those broke or would have broken an assumption.
 */

const NS =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:xml="http://www.w3.org/XML/1998/namespace"';

function doc(body: string): string {
  return `<w:document ${NS}><w:body>${body}</w:body></w:document>`;
}

function parse(body: string, styles?: string, settings?: string) {
  return parseOoxml({
    document: doc(body),
    settings,
    styles: styles === undefined ? undefined : `<w:styles ${NS}>${styles}</w:styles>`,
  });
}

describe('parseOoxml', () => {
  it('reads a paragraph with no properties at all', () => {
    const { paragraphs } = parse('<w:p><w:r><w:t>Action line.</w:t></w:r></w:p>');
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0]!.properties.styleId).toBeUndefined();
    expect(paragraphs[0]!.properties.indent).toBeUndefined();
    expect(paragraphs[0]!.runs).toEqual([{ kind: 'text', text: 'Action line.' }]);
  });

  it('reads both transitional and strict indent spellings', () => {
    const transitional = parse(
      '<w:p><w:pPr><w:ind w:left="1440" w:right="720"/></w:pPr><w:r><w:t>a</w:t></w:r></w:p>',
    );
    expect(transitional.paragraphs[0]!.properties.indent).toMatchObject({
      leftTwips: 1440,
      rightTwips: 720,
    });
    const strict = parse(
      '<w:p><w:pPr><w:ind w:start="1440" w:end="720"/></w:pPr><w:r><w:t>a</w:t></w:r></w:p>',
    );
    expect(strict.paragraphs[0]!.properties.indent).toMatchObject({
      leftTwips: 1440,
      rightTwips: 720,
    });
  });

  it('keeps an explicit zero distinct from an absent attribute', () => {
    // Real Word output writes `w:firstLine="0"` constantly; conflating it with "unset" would make
    // such a paragraph inherit a first-line indent it explicitly cancelled.
    const { paragraphs } = parse(
      '<w:p><w:pPr><w:ind w:left="0" w:firstLine="0"/></w:pPr><w:r><w:t>a</w:t></w:r></w:p>',
    );
    const indent = paragraphs[0]!.properties.indent;
    expect(indent?.leftTwips).toBe(0);
    expect(indent?.firstLineTwips).toBe(0);
    expect(indent?.hangingTwips).toBeUndefined();
  });

  it('returns no indent object when w:ind carries none of the four attributes', () => {
    const { paragraphs } = parse('<w:p><w:pPr><w:ind/></w:pPr><w:r><w:t>a</w:t></w:r></w:p>');
    expect(paragraphs[0]!.properties.indent).toBeUndefined();
  });

  it('reads tabs and breaks as runs, in document order', () => {
    const { paragraphs } = parse(
      '<w:p><w:r><w:tab/><w:tab/><w:t>JOHN</w:t><w:br/><w:t>after</w:t></w:r></w:p>',
    );
    expect(paragraphs[0]!.runs.map((run) => run.kind)).toEqual([
      'tab',
      'tab',
      'text',
      'break',
      'text',
    ]);
  });

  it('preserves leading spaces inside w:t', () => {
    // The entire spaces mechanism depends on this; trimming here would erase it silently.
    const { paragraphs } = parse(
      `<w:p><w:r><w:t xml:space="preserve">          CHARACTER</w:t></w:r></w:p>`,
    );
    expect(paragraphs[0]!.runs[0]!.text).toBe('          CHARACTER');
  });

  it('reads the run font from w:docDefaults, where real documents keep it', () => {
    // In all five samples, no run carried w:rFonts at all.
    const { context } = parse(
      '<w:p><w:r><w:t>a</w:t></w:r></w:p>',
      '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Courier Prime"/><w:sz w:val="24"/></w:rPr></w:rPrDefault></w:docDefaults>',
    );
    expect(context.documentDefaults?.runFont).toEqual({
      ascii: 'Courier Prime',
      halfPoints: 24,
    });
  });

  it('reads a style chain with indentation, justification and its own font', () => {
    const { context } = parse(
      '<w:p><w:pPr><w:pStyle w:val="Dialogue"/></w:pPr><w:r><w:t>a</w:t></w:r></w:p>',
      '<w:style w:styleId="Normal"/>' +
        '<w:style w:styleId="Dialogue"><w:basedOn w:val="Normal"/>' +
        '<w:pPr><w:ind w:left="1440" w:right="2160"/><w:jc w:val="left"/></w:pPr>' +
        '<w:rPr><w:rFonts w:ascii="Courier New"/></w:rPr></w:style>',
    );
    const style = context.styles.get('Dialogue');
    expect(style?.basedOn).toBe('Normal');
    expect(style?.indent).toMatchObject({ leftTwips: 1440, rightTwips: 2160 });
    expect(style?.justification).toBe('left');
    expect(style?.runFont?.ascii).toBe('Courier New');
  });

  it('reads tab stops, including a clear', () => {
    const { paragraphs } = parse(
      '<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="432"/><w:tab w:val="clear" w:pos="720"/></w:tabs></w:pPr><w:r><w:t>a</w:t></w:r></w:p>',
    );
    expect(paragraphs[0]!.properties.tabStops).toEqual([
      { alignment: 'left', positionTwips: 432 },
      { alignment: 'clear', positionTwips: 720 },
    ]);
  });

  it('skips a tab stop with no position rather than guessing one', () => {
    const { paragraphs } = parse(
      '<w:p><w:pPr><w:tabs><w:tab w:val="left"/></w:tabs></w:pPr><w:r><w:t>a</w:t></w:r></w:p>',
    );
    expect(paragraphs[0]!.properties.tabStops).toBeUndefined();
  });

  it('reads w:defaultTabStop from settings', () => {
    const { context } = parse(
      '<w:p><w:r><w:t>a</w:t></w:r></w:p>',
      undefined,
      `<w:settings ${NS}><w:defaultTabStop w:val="360"/></w:settings>`,
    );
    expect(context.defaultTabStopTwips).toBe(360);
  });

  it('leaves the default tab stop undefined when settings.xml is absent', () => {
    // One of the two FDX converters ships no settings.xml at all, so this is real behaviour and
    // the reason the layer above has a documented fallback rather than an assumption.
    const { context } = parse('<w:p><w:r><w:t>a</w:t></w:r></w:p>');
    expect(context.defaultTabStopTwips).toBeUndefined();
  });

  it('tracks table nesting, because a cell indent has a different origin', () => {
    const { paragraphs } = parse(
      '<w:p><w:r><w:t>body</w:t></w:r></w:p>' +
        '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
    );
    expect(paragraphs.map((p) => [p.runs[0]?.text, p.tableNesting])).toEqual([
      ['body', 0],
      ['cell', 1],
    ]);
  });

  it('counts nested tables rather than flipping a flag', () => {
    const { paragraphs } = parse(
      '<w:tbl><w:tr><w:tc><w:tbl><w:tr><w:tc><w:p><w:r><w:t>deep</w:t></w:r></w:p></w:tc></w:tr></w:tbl>' +
        '<w:p><w:r><w:t>outer</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
    );
    expect(paragraphs.map((p) => [p.runs[0]?.text, p.tableNesting])).toEqual([
      ['deep', 2],
      ['outer', 1],
    ]);
  });

  it('walks into a hyperlink rather than dropping its text', () => {
    const { paragraphs } = parse(
      '<w:p><w:hyperlink><w:r><w:t>linked</w:t></w:r></w:hyperlink></w:p>',
    );
    expect(paragraphs[0]!.runs[0]!.text).toBe('linked');
  });

  it('flags a list-numbered paragraph', () => {
    const { paragraphs } = parse(
      '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/></w:numPr></w:pPr><w:r><w:t>a</w:t></w:r></w:p>',
    );
    expect(paragraphs[0]!.hasNumbering).toBe(true);
  });

  it('ignores an unrecognized justification instead of coercing it', () => {
    const { paragraphs } = parse(
      '<w:p><w:pPr><w:jc w:val="someVendorValue"/></w:pPr><w:r><w:t>a</w:t></w:r></w:p>',
    );
    expect(paragraphs[0]!.properties.justification).toBeUndefined();
  });

  it('ignores a non-numeric measurement instead of producing NaN', () => {
    const { paragraphs } = parse(
      '<w:p><w:pPr><w:ind w:left="wide"/></w:pPr><w:r><w:t>a</w:t></w:r></w:p>',
    );
    expect(paragraphs[0]!.properties.indent).toBeUndefined();
  });

  it('tolerates a document with no body element', () => {
    const parsed = parseOoxml({
      document: `<w:document ${NS}><w:p><w:r><w:t>loose</w:t></w:r></w:p></w:document>`,
      settings: undefined,
      styles: undefined,
    });
    expect(parsed.paragraphs).toHaveLength(1);
  });
});
