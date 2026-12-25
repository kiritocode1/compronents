export type RetrievalMode = "search" | "recommend" | "discover";
export type Preference = "prefer" | "neutral" | "avoid";
export type Viewer = { owner: boolean };

/** What a resource is, from enrichment.ts. One vocabulary for every resource. */
export const RESOURCE_TYPES = [
  "library",
  "component",
  "component-library",
  "blog",
  "article",
  "tool",
  "skill",
  "gallery",
  "portfolio",
  "typeface",
  "asset",
  "course",
  "directory",
  "docs",
  "demo",
] as const;
export type ResourceType = (typeof RESOURCE_TYPES)[number];
export type ResourceSize = "small" | "medium" | "large";

/** Model-written labels merged at seed time (see enrichment.ts). */
export interface Enrichment {
  type: ResourceType[];
  /** Only for library, component and component-library; null when unclear. */
  size: ResourceSize | null;
  /** Task-shaped phrases: what someone types when this is the right pick. */
  reachFor: string[];
}

export interface Resource {
  id: string;
  aliases: string[];
  title: string;
  href: string;
  description: string;
  categories: string[];
  dateAdded: string;
  kind: string[];
  stack: string[];
  useFor: string[];
  /** Derived once at seed time from description text. "unknown" when unstated. */
  license: string;
  /** Inherited metadata is a discovery hint, never source evidence. */
  inferred: { kind: string[]; stack: string[]; useFor: string[] };
  /** Optional: database rows imported before enrichment do not carry these. */
  type?: ResourceType[];
  size?: ResourceSize | null;
  reachFor?: string[];
}

export interface PersonalPreference {
  resourceId: string;
  contextKey: string;
  preference: Preference;
  rating: number | null;
  note: string;
  testedAt: string | null;
  revision: number;
}

export interface Passage {
  id: string;
  resourceId: string;
  sourceUrl: string;
  heading: string;
  text: string;
  hash: string;
  fetchedAt: string;
  ordinal: number;
}

export interface RetrievalRequest {
  query: string;
  mode?: RetrievalMode;
  limit?: number;
  contextKey?: string;
  category?: string;
  kind?: string;
  stack?: string;
  license?: string;
}

export interface RetrievalHit {
  resource: Resource;
  score: number;
  match: "exact" | "text" | "related";
  reasons: string[];
  preference?: PersonalPreference;
  evidence: Passage[];
}

export interface RetrievalResult {
  query: string;
  mode: RetrievalMode;
  hits: RetrievalHit[];
  provider: "postgres" | "hybrid" | "catalog";
  notice?: string;
}

export class InspirationError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
    this.name = "InspirationError";
  }
}
