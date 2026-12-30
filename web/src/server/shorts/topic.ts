/** Posts made by the news Shorts carry topic "news: <story>". */
export const NEWS_TOPIC_PREFIX = "news: ";
export const isNewsTopic = (topic: string | null | undefined): boolean => !!topic && topic.startsWith(NEWS_TOPIC_PREFIX);

/** Marks the start of the shared part of a news description (sources, AI note, hashtags). */
export const NEWS_SOURCES_HEADING = "Sources:";

/** The story part of a news post (title and summary), without the sources and disclosure lines every post shares. */
export function newsCore(text: string): string {
  const i = text.indexOf(`\n${NEWS_SOURCES_HEADING}`);
  return (i >= 0 ? text.slice(0, i) : text).trim();
}
