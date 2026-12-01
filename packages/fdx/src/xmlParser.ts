/**
 * FDX's XML reader, now a re-export of `@finaler-draft/xml-parse`.
 *
 * **Why a shim rather than a rename at every call site.** DOCX import needs the same hardened
 * reader (`packages/docx/src/import`), so the implementation moved to a shared package. Keeping the
 * FDX-flavoured names here means `import.ts`, `import.test.ts` and `xmlParser.test.ts` are
 * unchanged by that move -- including `import.test.ts`'s `vi.doMock('./xmlParser.js', ...)`, which
 * mocks this module by path and still intercepts exactly what it did before. An unchanged test
 * suite is the whole point: it is what makes those 127 tests a safety net for the move rather than
 * something that had to be rewritten alongside it.
 *
 * The limits are the same values, under the same names. Nothing about FDX import's behaviour
 * changes, and nothing here adds behaviour of its own.
 */
export {
  childElements,
  XmlParseError as FdxXmlError,
  directText,
  firstChildElement,
  isXmlElement,
  MAX_XML_ELEMENT_COUNT as MAX_FDX_ELEMENT_COUNT,
  MAX_XML_ELEMENT_DEPTH as MAX_FDX_ELEMENT_DEPTH,
  MAX_XML_SOURCE_CHARACTERS as MAX_FDX_SOURCE_CHARACTERS,
  parseXml as parseFdxXml,
  rejectDoctypeOrDtd,
  type XmlElement,
  type XmlNode,
  type XmlParseErrorCode as FdxXmlErrorCode,
} from '@finaler-draft/xml-parse';
