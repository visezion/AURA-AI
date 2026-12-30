/** What each connector needs from the owner. Pure data: used by the settings form (browser) and the server action. */
import type { Channel, ConnectorKind } from "@/db/schema";

export type FieldSpec = {
  name: string;
  label: string;
  type?: "text" | "url" | "password" | "number" | "checkbox" | "select";
  /** Choices for type "select". */
  options?: { value: string; label: string }[];
  /** Stored encrypted and never shown again. */
  secret?: boolean;
  /** Used once while connecting, never stored (e.g. a short-lived token that is exchanged). */
  transient?: boolean;
  required?: boolean;
  placeholder?: string;
  help?: string;
  defaultValue?: string;
  max?: number;
};

export type ConnectorSpec = {
  kind: ConnectorKind;
  channel: Channel;
  title: string;
  /** Step-by-step instructions shown above the form. */
  steps: string[];
  fields: FieldSpec[];
  /** Short cost warning shown wherever the connector is offered. */
  costNote?: string;
  /** Connected through an OAuth redirect instead of a token form. */
  oauth?: boolean;
};

export const CONNECTOR_SPECS: Partial<Record<ConnectorKind, ConnectorSpec>> = {
  bluesky: {
    kind: "bluesky",
    channel: "bluesky",
    title: "Bluesky",
    steps: [
      "In Bluesky, open Settings › Privacy and security › App passwords and add an app password named “AURA”.",
      "Enter your handle (for example name.bsky.social) and paste the app password. Never use your main password.",
    ],
    fields: [
      { name: "handle", label: "Handle", required: true, placeholder: "name.bsky.social", max: 253 },
      { name: "appPassword", label: "App password", type: "password", secret: true, required: true, placeholder: "xxxx-xxxx-xxxx-xxxx", max: 100 },
      { name: "service", label: "Server (leave as is unless you self-host)", type: "url", defaultValue: "https://bsky.social", max: 300 },
    ],
  },
  linkedin: {
    kind: "linkedin",
    channel: "linkedin",
    title: "LinkedIn",
    oauth: true,
    steps: [
      "At linkedin.com/developers create an app (LinkedIn asks you to link a Company Page you manage).",
      "In the app's Products tab add “Share on LinkedIn” and “Sign in with LinkedIn using OpenID Connect” (both self-serve).",
      "In the Auth tab add this redirect URL exactly: {redirect}",
      "Paste the Client ID and Client secret below and press Connect. LinkedIn asks you to approve; access lasts 60 days, then press Reconnect.",
    ],
    fields: [
      { name: "clientId", label: "Client ID", required: true, max: 100 },
      { name: "clientSecret", label: "Client secret", type: "password", secret: true, required: true, max: 200 },
    ],
  },
  facebook: {
    kind: "facebook",
    channel: "facebook",
    title: "Facebook Page",
    steps: [
      "At developers.facebook.com create an app and pick the use case “Manage everything on your Page”. In App settings › Basic fill in the Privacy Policy URL, Terms URL, User data deletion URL, app icon and contact email (Settings › Connections lists Aura's URLs). You are the app's admin, so posting to your own Page needs no App Review while the app stays in Development mode.",
      "Open Tools › Graph API Explorer, pick your app, add the permissions pages_show_list, pages_manage_posts, pages_read_engagement, pages_read_user_content and pages_manage_engagement (plus publish_video for videos; the last two let AURA read and answer comments), press Generate Access Token and tick your Page.",
      "Paste the App ID, App secret and that (short-lived) token below. AURA exchanges it for a Page token that does not expire and forgets the rest. Without the App secret, first extend the token in Tools › Access Token Debugger (Extend Access Token) and paste the long-lived one.",
    ],
    fields: [
      { name: "appId", label: "App ID", required: true, transient: true, max: 50 },
      { name: "appSecret", label: "App secret (optional when the token is long-lived)", type: "password", transient: true, max: 200 },
      { name: "userToken", label: "User access token from Graph API Explorer", type: "password", transient: true, required: true, max: 2000 },
      { name: "pageId", label: "Page ID (optional — leave empty to use your first Page)", max: 50 },
    ],
  },
  x: {
    kind: "x",
    channel: "x",
    title: "X",
    costNote: "X bills each post to your developer credits: about $0.015, or $0.20 with a link",
    oauth: true,
    steps: [
      "X charges every API post to credits you buy in the X Developer Console (about $0.015 per post, about $0.20 if it contains a link). AURA never buys credits.",
      "In the Developer Console create an app, set User authentication to OAuth 2.0, type “Web App” (confidential client), permission Read and write.",
      "Add this callback URL exactly: {redirect127}  — X only accepts 127.0.0.1 for local use, so open AURA at http://127.0.0.1:3000 (sign in again there) before pressing Connect.",
      "Paste the OAuth 2.0 Client ID and Client secret, set your limits and press Connect.",
    ],
    fields: [
      { name: "clientId", label: "OAuth 2.0 Client ID", required: true, max: 200 },
      { name: "clientSecret", label: "OAuth 2.0 Client secret", type: "password", secret: true, required: true, max: 200 },
      { name: "monthlyCap", label: "Most posts per month", type: "number", required: true, defaultValue: "20", max: 6 },
      { name: "includeLinks", label: "Keep links in X posts (about $0.20 per post instead of $0.015)", type: "checkbox" },
      { name: "acceptCost", label: "I understand X charges my developer account for each post", type: "checkbox", required: true },
    ],
  },
  tiktok: {
    kind: "tiktok",
    channel: "tiktok",
    title: "TikTok",
    oauth: true,
    steps: [
      "TikTok is video-only: AURA uploads an MP4 made in the Creative Studio. A post needs a video attached (put [[video:ASSET_ID]] in the post text, using the video's number from Creative Studio); text-only posts are refused.",
      "At developers.tiktok.com create an app, add the products “Login Kit” and “Content Posting API”, and add the scopes user.info.basic and video.upload (plus video.publish if you will use direct posting).",
      "Under Login Kit add this redirect URI exactly: {redirectTiktok}  — TikTok requires https, so local http addresses will not work until AURA has a public https address.",
      "Paste the Client key and Client secret below and press Continue. TikTok asks you to approve; access renews itself for about 180 days, then press Reconnect.",
    ],
    fields: [
      { name: "clientId", label: "Client key", required: true, max: 200 },
      { name: "clientSecret", label: "Client secret", type: "password", secret: true, required: true, max: 200 },
      {
        name: "postingMode",
        label: "Posting mode",
        type: "select",
        defaultValue: "inbox",
        options: [
          { value: "inbox", label: "Inbox (recommended): the video lands in your TikTok inbox as a draft and you finish posting in the TikTok app" },
          { value: "direct", label: "Direct post: AURA posts without opening TikTok (needs the video.publish scope)" },
        ],
        help: "Direct posting only works publicly after TikTok audits your app. Until then TikTok forces every direct post to private (only you can see it).",
      },
      { name: "audited", label: "My TikTok app has passed TikTok's Content Posting API audit (leave unticked if unsure: posts then stay private)", type: "checkbox" },
    ],
  },
  devto: {
    kind: "devto",
    channel: "blog",
    title: "DEV (dev.to)",
    steps: ["On dev.to open Settings › Extensions › DEV Community API Keys, generate a key named “AURA” and paste it below."],
    fields: [
      { name: "apiKey", label: "API key", type: "password", secret: true, required: true, max: 200 },
      { name: "tags", label: "Tags (up to 4, comma separated)", placeholder: "opensource, selfhosted, email, linux", max: 120 },
      { name: "canonicalBase", label: "Canonical site (optional)", type: "url", placeholder: "https://github.com/visezion/mailbridge", max: 300 },
    ],
  },
  wordpress: {
    kind: "wordpress",
    channel: "blog",
    title: "WordPress site",
    steps: [
      "In your WordPress admin open Users › Profile › Application Passwords, add one named “AURA” and copy it.",
      "Enter the site address, your username and that application password (self-hosted WordPress 5.6 or newer).",
    ],
    fields: [
      { name: "siteUrl", label: "Site address", type: "url", required: true, placeholder: "https://blog.example.com", max: 300 },
      { name: "username", label: "Username", required: true, max: 100 },
      { name: "appPassword", label: "Application password", type: "password", secret: true, required: true, max: 200 },
    ],
  },
  github: {
    kind: "github",
    channel: "blog",
    title: "GitHub repository (website content)",
    steps: [
      "On GitHub open Settings › Developer settings › Personal access tokens › Fine-grained tokens and generate a token for ONE repository only.",
      "Give it the single permission “Contents: Read and write”. Nothing else is needed.",
      "Enter the repository as owner/name, the branch and the folder AURA may write into (for example docs/ or content/blog/). AURA writes Markdown files with front matter and commits “AURA: publish <slug>”.",
    ],
    fields: [
      { name: "token", label: "Fine-grained access token", type: "password", secret: true, required: true, max: 300 },
      { name: "repo", label: "Repository (owner/name)", required: true, placeholder: "acme/website", max: 200 },
      { name: "branch", label: "Branch", defaultValue: "main", max: 100 },
      { name: "pathPrefix", label: "Folder", placeholder: "content/blog/", defaultValue: "content/blog/", max: 200 },
    ],
  },
  webhook: {
    kind: "webhook",
    channel: "blog",
    title: "Webhook (your own website or CMS)",
    steps: [
      "Create an https endpoint on your site that accepts POST requests with a JSON body.",
      "AURA signs every request: header X-Aura-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of \"t.body\" with your secret>. Check it and answer with a 2xx status.",
      "Enter the endpoint address and a long random secret that you also store on your site.",
    ],
    fields: [
      { name: "url", label: "Endpoint address (https)", type: "url", required: true, placeholder: "https://example.com/api/aura-publish", max: 500 },
      { name: "secret", label: "Signing secret", type: "password", secret: true, required: true, max: 200 },
    ],
  },
  search_console: {
    kind: "search_console",
    channel: "blog",
    title: "Google Search Console",
    oauth: true,
    steps: [
      "In Google Cloud Console create an OAuth client (type Web application) and enable the Search Console API.",
      "Add this redirect URL exactly: {redirect}",
      "Enter the Client ID, Client secret and your Search Console property (https://example.com/ or sc-domain:example.com), then press Connect. AURA only asks for read-only access.",
    ],
    fields: [
      { name: "clientId", label: "Client ID", required: true, max: 200 },
      { name: "clientSecret", label: "Client secret", type: "password", secret: true, required: true, max: 200 },
      { name: "siteUrl", label: "Search Console property", required: true, placeholder: "https://example.com/", max: 300 },
    ],
  },
  instagram: {
    kind: "instagram",
    channel: "instagram",
    title: "Instagram",
    steps: [
      "Instagram must be a Professional account (Business or Creator): in the Instagram app open Settings › Account type and tools.",
      "Either way A, Instagram Login: at developers.facebook.com add the use case “Manage messaging & content on Instagram”, add your account as an Instagram tester, press “Generate token” in Instagram › API setup (instagram_business_basic, instagram_business_content_publish, instagram_business_manage_comments) and paste only the Instagram access token. AURA renews it every week.",
      "Or way B, through your Facebook Page (when Meta will not create the business portfolio way A needs): link the Instagram account to your Facebook Page (Page settings › Linked accounts › Instagram). In Graph API Explorer generate a token for your app with pages_show_list, pages_read_engagement, instagram_basic, instagram_content_publish and instagram_manage_comments, tick the Page, and paste the App ID, App secret and that token. AURA keeps only the Page's token, which does not expire.",
      "AURA posts its videos as Reels straight from its own storage. Pictures need AURA to have a public https address (AURA_PUBLIC_URL); until then Instagram gets videos only.",
    ],
    fields: [
      { name: "accessToken", label: "Instagram access token (way A)", type: "password", secret: true, max: 1000 },
      { name: "appId", label: "Meta App ID (way B)", transient: true, max: 50 },
      { name: "appSecret", label: "Meta App secret (way B)", type: "password", transient: true, max: 200 },
      { name: "userToken", label: "User access token from Graph API Explorer (way B)", type: "password", transient: true, max: 2000 },
      { name: "pageId", label: "Facebook Page ID (way B, optional — leave empty to use your first Page)", max: 50 },
    ],
  },
  threads: {
    kind: "threads",
    channel: "threads",
    title: "Threads",
    steps: [
      "At developers.facebook.com create an app with the use case “Access the Threads API”, add the permissions threads_basic, threads_content_publish, threads_manage_insights, threads_read_replies and threads_manage_replies, and add your Threads account as a Threads tester (accept the invite in Threads › Settings › Account › Website permissions).",
      "In the app's Threads › Use cases › Customize page, generate a user token for your account and paste it below. AURA renews it every week.",
      "Text posts work at once. Pictures and videos need AURA to have a public https address (AURA_PUBLIC_URL); until then posts go out as text.",
    ],
    fields: [{ name: "accessToken", label: "Threads access token", type: "password", secret: true, required: true, max: 1000 }],
  },
  youtube: {
    kind: "youtube",
    channel: "youtube",
    title: "YouTube (Shorts)",
    steps: [
      "In Google Cloud Console create a project, enable “YouTube Data API v3”, configure the OAuth consent screen (add yourself as a test user) and create an OAuth client of type “Web application” with the redirect URI https://developers.google.com/oauthplayground",
      "Open developers.google.com/oauthplayground, press the gear icon, tick “Use your own OAuth credentials” and enter the client ID and secret. Authorize the scopes https://www.googleapis.com/auth/youtube.upload, https://www.googleapis.com/auth/youtube.readonly and https://www.googleapis.com/auth/youtube.force-ssl (to answer comments) with the Google account that owns the channel, then press “Exchange authorization code for tokens” and copy the refresh token.",
      "Paste the client ID, client secret and refresh token below. AURA uploads its vertical ad videos as Shorts. Google keeps uploads from unverified API projects private until the project passes YouTube's API audit (request it in the YouTube API Services audit form); AURA reports it on each post when that happens.",
      "Publish the OAuth consent screen (“In production”) so the refresh token does not expire after 7 days.",
    ],
    fields: [
      { name: "clientId", label: "OAuth client ID", required: true, max: 200 },
      { name: "clientSecret", label: "OAuth client secret", type: "password", secret: true, required: true, max: 200 },
      { name: "refreshToken", label: "Refresh token", type: "password", secret: true, required: true, max: 1000 },
      {
        name: "privacy",
        label: "Visibility",
        type: "select",
        defaultValue: "public",
        options: [
          { value: "public", label: "Public" },
          { value: "unlisted", label: "Unlisted (only people with the link)" },
        ],
      },
      { name: "categoryId", label: "Category ID (28 = Science & Technology, 22 = People & Blogs)", defaultValue: "28", max: 4 },
    ],
  },
  pinterest: {
    kind: "pinterest",
    channel: "pinterest",
    title: "Pinterest",
    steps: [
      "Pinterest needs a free Business account. At developers.pinterest.com create an app (Pinterest reviews it; Trial access works at once but Pins stay visible only to you until Standard access is granted).",
      "In the app page generate an access token with the scopes boards:read, boards:write, pins:read, pins:write and user_accounts:read (Pinterest needs boards:write to add a Pin to a board). Paste it below, with the refresh token, app ID and app secret so AURA can renew it every month.",
      "Enter the ID of the board AURA should pin to (open the board, then use Share › Copy link or the board's API ID from the boards list).",
      "Every Pin uses one of AURA's pictures, sent from its own storage.",
    ],
    fields: [
      { name: "accessToken", label: "Access token", type: "password", secret: true, required: true, max: 2000 },
      { name: "boardId", label: "Board ID", required: true, max: 100 },
      { name: "refreshToken", label: "Refresh token (optional, renews the access token)", type: "password", secret: true, max: 2000 },
      { name: "clientId", label: "App ID (optional, needed for renewal)", max: 100 },
      { name: "clientSecret", label: "App secret (optional, needed for renewal)", type: "password", secret: true, max: 200 },
    ],
  },
  telegram: {
    kind: "telegram",
    channel: "telegram",
    title: "Telegram channel",
    steps: [
      "In Telegram open @BotFather, send /newbot and copy the bot token it gives you.",
      "Open your channel › Administrators › Add administrator, choose the bot and allow it to post messages.",
      "Paste the bot token and the channel (@channelname, or its numeric id for a private channel).",
    ],
    fields: [
      { name: "botToken", label: "Bot token", type: "password", secret: true, required: true, placeholder: "123456789:AA…", max: 200 },
      { name: "chatId", label: "Channel", required: true, placeholder: "@yourchannel", max: 100 },
    ],
  },
  hashnode: {
    kind: "hashnode",
    channel: "blog",
    title: "Hashnode blog",
    steps: [
      "On hashnode.com open Settings › Developer and generate a personal access token.",
      "Enter the token, your publication's address (for example yourname.hashnode.dev) and up to 5 tags. AURA publishes its articles there with a link back to the original.",
    ],
    fields: [
      { name: "token", label: "Personal access token", type: "password", secret: true, required: true, max: 200 },
      { name: "host", label: "Publication address", required: true, placeholder: "yourname.hashnode.dev", max: 200 },
      { name: "tags", label: "Tags (comma separated, up to 5)", required: true, placeholder: "opensource, self-hosted, email", max: 200 },
    ],
  },
  reddit: {
    kind: "reddit",
    channel: "reddit",
    title: "Reddit (your own subreddit)",
    steps: [
      "Create a subreddit for the product (for example r/YourProduct) with the account AURA will use. AURA only posts in a subreddit that account moderates; it never posts in other communities.",
      "Reddit's Data API terms require approval for commercial use: request access at reddit.com/wiki/api before connecting.",
      "At reddit.com/prefs/apps create an app of type “script” (redirect URI http://localhost:8080). Copy the client ID (under the app name) and the secret.",
      "Enter them with the account's username and password. Accounts with two-factor login cannot use this connection; use a dedicated account for the product.",
    ],
    fields: [
      { name: "clientId", label: "Client ID", required: true, max: 100 },
      { name: "clientSecret", label: "Client secret", type: "password", secret: true, required: true, max: 200 },
      { name: "username", label: "Reddit username", required: true, max: 50 },
      { name: "password", label: "Reddit password", type: "password", secret: true, required: true, max: 200 },
      { name: "subreddit", label: "Your subreddit", required: true, placeholder: "r/YourProduct", max: 50 },
    ],
  },
  google_business: {
    kind: "google_business",
    channel: "google_business",
    title: "Google Business Profile",
    steps: [
      "Google gives API access to Business Profile on request: in Google Cloud Console create a project and submit the Business Profile API access form (developers.google.com/my-business/content/prereqs). Once approved, enable “My Business Business Information API” and “Google My Business API”.",
      "Create an OAuth client (Web application) with the redirect URI https://developers.google.com/oauthplayground. In the OAuth Playground (gear icon › use your own credentials) authorize https://www.googleapis.com/auth/business.manage with the Google account that manages the profile, exchange the code and copy the refresh token.",
      "Enter the client ID, secret, refresh token, and the account and location IDs (numbers from the Business Profile Manager address or the API). Links in updates become the “Learn more” button.",
    ],
    fields: [
      { name: "clientId", label: "OAuth client ID", required: true, max: 200 },
      { name: "clientSecret", label: "OAuth client secret", type: "password", secret: true, required: true, max: 200 },
      { name: "refreshToken", label: "Refresh token", type: "password", secret: true, required: true, max: 1000 },
      { name: "accountId", label: "Account ID", required: true, placeholder: "123456789012345678901", max: 60 },
      { name: "locationId", label: "Location ID", required: true, placeholder: "1234567890123456789", max: 60 },
      { name: "language", label: "Language code", defaultValue: "en", max: 10 },
    ],
  },
  imap: {
    kind: "imap",
    channel: "email",
    title: "Inbox (IMAP, read replies)",
    steps: [
      "Use a mailbox that receives replies to AURA's outreach. Create an app password if your provider offers one.",
      "AURA only reads and classifies replies. The connection is tested by the inbox sync, not when you save it.",
    ],
    fields: [
      { name: "host", label: "IMAP server", required: true, placeholder: "imap.example.com", max: 253 },
      { name: "port", label: "Port", type: "number", defaultValue: "993", max: 5 },
      { name: "user", label: "User name", required: true, max: 200 },
      { name: "password", label: "Password", type: "password", secret: true, required: true, max: 300 },
      { name: "mailbox", label: "Mailbox", defaultValue: "INBOX", max: 100 },
    ],
  },
};

export const FORM_KINDS = [
  "bluesky",
  "linkedin",
  "facebook",
  "x",
  "tiktok",
  "instagram",
  "threads",
  "youtube",
  "pinterest",
  "telegram",
  "reddit",
  "google_business",
  "devto",
  "hashnode",
  "wordpress",
  "github",
  "webhook",
  "search_console",
  "imap",
] as const satisfies readonly ConnectorKind[];
