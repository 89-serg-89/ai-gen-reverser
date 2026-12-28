// Санитизация путей в текстах ошибок/логов (15.2): Windows-пути с `\` и `/` (в т.ч. с пробелами
// и прозаическими словами внутри сегментов), file:// URL, UNC и Unix-пути (включая одиночный
// /tmp и пути с пробелами) → <path>. Жадное сопоставление до явных разделителей
// (" ' < > | , ; : перевод строки) может проглотить хвост фразы — это осознанно безопаснее
// утечки части пути. Общий помощник для quality-passport и CLI.

const FILE_URL_RE = /file:\/\/[^"'<>|,;\r\n]+/gi;
const UNC_RE = /\\\\[^"'<>|,;:\r\n]+/g;
const WINDOWS_DRIVE_RE = /(?<![A-Za-z0-9])[A-Za-z]:[\\/][^"'<>|,;:\r\n]*/g;
const UNIX_PATH_RE = /(^|[\s"'(=,\[])\/[^\s"'<>|,;:\r\n][^"'<>|,;:\r\n]*/g;

/** Заменяет абсолютные Windows/Unix/UNC/file-URL пути на <path>; не трогает относительные и and/or. */
export function redactQualityPaths(text: string): string {
  let result = text;
  result = result.replace(FILE_URL_RE, "<path>");
  result = result.replace(UNC_RE, "<path>");
  result = result.replace(WINDOWS_DRIVE_RE, "<path>");
  result = result.replace(UNIX_PATH_RE, "$1<path>");
  return result;
}
