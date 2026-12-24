/** What each connector needs from the owner. Pure data: used by the settings form (browser) and the server action. */
import type { Channel, ConnectorKind } from "@/db/schema";

export type FieldSpec = {
  name: string;
  label: string;
  type?: "text" | "url" | "password" | "number" | "checkbox";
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
      "At developers.facebook.com create an app (type Business or “Other”); you are its admin, so no App Review is needed to post to your own Page.",
      "Open Tools › Graph API Explorer, pick your app, add the permissions pages_show_list, pages_manage_posts and pages_read_engagement, and press Generate Access Token.",
      "Paste the App ID, App secret and that (short-lived) token below. AURA exchanges it for a Page token that does not expire and forgets the rest.",
    ],
    fields: [
      { name: "appId", label: "App ID", required: true, transient: true, max: 50 },
      { name: "appSecret", label: "App secret", type: "password", transient: true, required: true, max: 200 },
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
};

export const FORM_KINDS = ["bluesky", "linkedin", "facebook", "x", "devto", "wordpress"] as const satisfies readonly ConnectorKind[];
