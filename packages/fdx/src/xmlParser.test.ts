import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as parser from '@finaler-draft/xml-parse';
import {
  childElements,
  directText,
  firstChildElement,
  isXmlElement,
  MAX_FDX_ELEMENT_COUNT,
  MAX_FDX_ELEMENT_DEPTH,
  MAX_FDX_SOURCE_CHARACTERS,
  FdxXmlError,
  parseFdxXml,
  rejectDoctypeOrDtd,
} from './xmlParser.js';

/**
 * The parser's own behaviour is tested in `@finaler-draft/xml-parse`, where it now lives. What is
 * left to verify here is the thing that could silently break FDX import: that this module still
 * re-exports exactly what it used to, under the names FDX uses, bound to the same functions.
 *
 * Identity, not just presence. A shim that re-exported a *different* implementation with the right
 * names would satisfy a presence check and still be wrong.
 */
describe('xmlParser (re-export shim over @finaler-draft/xml-parse)', () => {
  it('re-exports the parser under its FDX name, as the same function', () => {
    expect(parseFdxXml).toBe(parser.parseXml);
  });

  it('re-exports the error class under its FDX name', () => {
    expect(FdxXmlError).toBe(parser.XmlParseError);
    expect(new FdxXmlError('not_xml', 'x')).toBeInstanceOf(parser.XmlParseError);
  });

  it('re-exports every limit under its FDX name, with the same value', () => {
    expect(MAX_FDX_SOURCE_CHARACTERS).toBe(parser.MAX_XML_SOURCE_CHARACTERS);
    expect(MAX_FDX_ELEMENT_DEPTH).toBe(parser.MAX_XML_ELEMENT_DEPTH);
    expect(MAX_FDX_ELEMENT_COUNT).toBe(parser.MAX_XML_ELEMENT_COUNT);
  });

  it('re-exports the tree helpers unchanged', () => {
    expect(childElements).toBe(parser.childElements);
    expect(directText).toBe(parser.directText);
    expect(firstChildElement).toBe(parser.firstChildElement);
    expect(isXmlElement).toBe(parser.isXmlElement);
    expect(rejectDoctypeOrDtd).toBe(parser.rejectDoctypeOrDtd);
  });

  /*
   * Moved back from `@finaler-draft/xml-parse` when the parser was extracted: it reads a real Final
   * Draft 13 reference document from `packages/fdx/fixtures`, so it is an FDX test that happens to
   * exercise the parser, not a parser test. It also makes this file a genuine end-to-end check that
   * the shim reaches a working implementation, rather than only that the names line up.
   */
  it('parses the real FD13 reference fixture into a tree with no error', () => {
    const path = new URL('../fixtures/final-draft-13-reference.fdx', import.meta.url);
    const source = fs.readFileSync(path, 'utf8');
    const root = parseFdxXml(source);
    expect(root.tag).toBe('FinalDraft');
  });

  it('still parses through the shim, so FDX import is reading real output', () => {
    const root = parseFdxXml(
      '<FinalDraft><Paragraph Type="Action"><Text>Hi</Text></Paragraph></FinalDraft>',
    );
    expect(root.tag).toBe('FinalDraft');
    expect(directText(firstChildElement(firstChildElement(root, 'Paragraph')!, 'Text')!)).toBe(
      'Hi',
    );
  });
});
