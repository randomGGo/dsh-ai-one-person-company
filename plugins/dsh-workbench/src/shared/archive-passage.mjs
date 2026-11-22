export function archiveDocumentLines(text) {
  return text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
}

export function validArchiveLineRange(startLine, endLine, lineCount) {
  return Number.isSafeInteger(startLine) && Number.isSafeInteger(endLine)
    && startLine > 0 && endLine >= startLine && endLine <= lineCount && endLine - startLine < 80;
}
