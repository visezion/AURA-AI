import type { ResearchSource } from "../types";
import { bluesky } from "./bluesky";
import { github } from "./github";
import { hackernews } from "./hackernews";
import { mastodon } from "./mastodon";
import { producthunt } from "./producthunt";
import { reddit } from "./reddit";
import { stackexchange } from "./stackexchange";

/**
 * Registered research sources, in the order they are tried. Owned by the research-sources module:
 * each source lives in its own file in this folder and is added here.
 */
export const SOURCES: ResearchSource[] = [hackernews, stackexchange, github, mastodon, reddit, producthunt, bluesky];
