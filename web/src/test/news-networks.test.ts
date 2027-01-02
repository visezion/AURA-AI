import { describe, expect, it } from "vitest";
import { CHANNEL_RULES } from "@/server/policy";
import { chosenNetworks, networkCategories, networksFor, newsCaption, wantedCategories } from "@/server/shorts/networks";
import { NEWS_CATEGORIES } from "@/server/shorts/script";
import { AI_NOTE, newsCore } from "@/server/shorts/topic";

const parts = {
  title: "Northern lights seen far south after solar storm",
  summary:
    "A strong solar storm sent the northern lights much further south than usual on Monday night. Skywatchers in several countries shared photos of pink and green skies. Forecasters say more displays are possible this week.",
  sources: [
    { outlet: "BBC News", url: "https://www.bbc.co.uk/news/science-1" },
    { outlet: "NPR", url: "https://www.npr.org/2027/03/10/aurora" },
    { outlet: "BBC News", url: "https://www.bbc.co.uk/news/science-2" },
  ],
  credits: ["Video by Ann on Pexels (https://www.pexels.com/video/2/)"],
  hashtags: ["NorthernLights", "SolarStorm", "Space"],
};

describe("which networks get which news", () => {
  it("gives YouTube every category until the admin chooses, then follows the choice exactly", () => {
    const start = networkCategories({});
    expect(start.youtube).toEqual([...NEWS_CATEGORIES]);
    expect(start.tiktok).toEqual([]);
    expect(chosenNetworks(start)).toEqual(["youtube"]);

    const cats = networkCategories({ networks: { youtube: [], tiktok: ["sports", "tech", "nonsense"], facebook: ["world", "sports"] } });
    expect(cats.youtube).toEqual([]);
    expect(cats.tiktok).toEqual(["tech", "sports"]);
    expect(chosenNetworks(cats)).toEqual(["tiktok", "facebook"]);
    // Only connected networks count.
    expect(wantedCategories(cats, ["tiktok"])).toEqual(["tech", "sports"]);
    expect(wantedCategories(cats, ["tiktok", "facebook"])).toEqual(["world", "tech", "sports"]);
    expect(networksFor("sports", cats, ["tiktok", "facebook"])).toEqual(["tiktok", "facebook"]);
    expect(networksFor("world", cats, ["tiktok"])).toEqual([]);
  });
});

describe("captions for each network", () => {
  it("keeps the full description where there is room, with sources, credits and the AI note", () => {
    const t = newsCaption("tiktok", parts)!;
    expect(t.length).toBeLessThanOrEqual(CHANNEL_RULES.tiktok!.maxLength);
    expect(t).toContain("- BBC News: https://www.bbc.co.uk/news/science-1");
    expect(t).toContain("Footage and photos:\n- Video by Ann on Pexels");
    expect(t).toContain(AI_NOTE);
    expect(t).toContain("#News #NorthernLights");
    expect(t).not.toContain("#Shorts");
    // Repeat checks compare only the story part.
    expect(newsCore(t)).toBe(`${parts.title}\n\n${parts.summary}`);
  });

  it("shortens for Mastodon and Telegram but never drops the outlets or the picture credits", () => {
    for (const ch of ["mastodon", "telegram"] as const) {
      const t = newsCaption(ch, parts)!;
      expect(t.length).toBeLessThanOrEqual(CHANNEL_RULES[ch]!.maxLength);
      expect(t).toContain("BBC News");
      expect(t).toContain("NPR");
      expect(t).toContain("Video by Ann on Pexels");
      expect(t).toContain("AI voice");
      expect(t.startsWith(parts.title)).toBe(true);
    }
  });

  it("gives up on a network too short for the credits", () => {
    const many = { ...parts, credits: Array.from({ length: 8 }, (_, i) => `Photo ${i} by Someone With A Long Name, CC BY-SA 4.0, via Wikimedia Commons (https://commons.wikimedia.org/wiki/File:${i}.jpg)`) };
    expect(newsCaption("mastodon", many)).toBeNull();
    expect(newsCaption("facebook", many)).not.toBeNull();
  });
});
