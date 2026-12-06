/**
 * DOCX import, indentation layer.
 *
 * This is the half of DOCX import that answers "where does this paragraph's text begin, and which
 * horizontal positions does this document use" -- deliberately separated from both the OOXML
 * *parsing* that will feed it and the element *classification* that will consume it.
 *
 * The separation is the point. Parsing is tedious but mechanical; classification is a judgement
 * call that will need a confirmation UI. Between them sits one question with an objectively correct
 * answer -- a number of twips -- and that question is worth isolating because it is where the
 * difficulty actually lives: a writer can express the same indentation through a paragraph margin,
 * a first-line indent, a hanging indent, tab characters, literal spaces, or a named style that
 * does any of those, and every one of them has to collapse to the same comparable number before
 * anything downstream can reason about structure.
 *
 * Nothing here reads a file, unzips an archive, or parses XML. The input is a faithful description
 * of WordprocessingML (`ooxmlModel.ts`), which keeps this layer testable against hand-built
 * fixtures for each mechanism rather than against sample documents that happen to be available.
 */

export {
  DEFAULT_TAB_STOP_TWIPS,
  TWIPS_PER_INCH,
  type OoxmlDocumentContext,
  type OoxmlIndent,
  type OoxmlJustification,
  type OoxmlParagraph,
  type OoxmlParagraphProperties,
  type OoxmlRun,
  type OoxmlStyle,
  type OoxmlTabStop,
} from './ooxmlModel.js';

export {
  MAX_STYLE_CHAIN_DEPTH,
  resolveParagraphProperties,
  resolveStyleChain,
  type ResolvedParagraphProperties,
} from './paragraphProperties.js';

export {
  measureLeadingOffset,
  type LeadingOffsetMeasurement,
  type OffsetExactness,
  type OffsetMechanism,
} from './leadingOffset.js';

export {
  CLUSTER_TOLERANCE_TWIPS,
  clusterIndents,
  MAX_USABLE_CLUSTERS,
  type IndentCluster,
  type IndentClusterAnalysis,
} from './indentClusters.js';

export {
  DocxArchiveError,
  DOCUMENT_PART,
  MAX_ARCHIVE_BYTES,
  MAX_COMPRESSION_RATIO,
  MAX_PART_BYTES,
  readDocxParts,
  SETTINGS_PART,
  STYLES_PART,
  type DocxArchiveErrorCode,
  type DocxParts,
} from './readArchive.js';

export { parseOoxml, type ParsedDocx } from './parseOoxml.js';

export { analyzeDocxIndentation, type DocxIndentationAnalysis } from './analyze.js';

export {
  classifyParagraphs,
  LEFT_MARGIN_TOLERANCE_TWIPS,
  type ClassificationBasis,
  type ClassificationResult,
  type ClassifiedParagraph,
} from './classify.js';

export { classifyStyleName, type StyleVerdict } from './styleNames.js';

export {
  isAllCaps,
  looksLikeCharacterCue,
  looksLikeParenthetical,
  looksLikeProse,
  looksLikeSceneHeading,
  looksLikeShot,
  looksLikeTransition,
  readTextEvidence,
  type TextEvidence,
} from './textEvidence.js';

export {
  assembleBlocks,
  splitSceneNumber,
  type AssembleOptions,
  type AssembledBlock,
  type AssemblyResult,
} from './assembleBlocks.js';

export { assembleTitlePage, type AssembledTitlePage, type TitlePageAssembly } from './titlePage.js';

export {
  docxToScreenplay,
  DocxImportError,
  type DocxImportErrorCode,
  type DocxImportOptions,
  type DocxImportReport,
  type DocxImportResult,
} from './toScreenplay.js';
