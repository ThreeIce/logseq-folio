export interface ZoteroCreatorLike {
  readonly creatorType?: unknown;
  readonly firstName?: unknown;
  readonly lastName?: unknown;
  readonly name?: unknown;
}

export const ZOTERO_PRIMARY_CREATOR_ROLES: Readonly<Record<string, string>> = {
  artwork: 'artist',
  attachment: 'author',
  audioRecording: 'performer',
  bill: 'sponsor',
  blogPost: 'author',
  book: 'author',
  bookSection: 'author',
  case: 'author',
  computerProgram: 'programmer',
  conferencePaper: 'author',
  dataset: 'author',
  dictionaryEntry: 'author',
  document: 'author',
  email: 'author',
  encyclopediaArticle: 'author',
  film: 'director',
  forumPost: 'author',
  hearing: 'contributor',
  instantMessage: 'author',
  interview: 'interviewee',
  journalArticle: 'author',
  letter: 'author',
  magazineArticle: 'author',
  manuscript: 'author',
  map: 'cartographer',
  newspaperArticle: 'author',
  patent: 'inventor',
  podcast: 'podcaster',
  preprint: 'author',
  presentation: 'presenter',
  radioBroadcast: 'director',
  report: 'author',
  standard: 'author',
  statute: 'author',
  thesis: 'author',
  tvBroadcast: 'director',
  videoRecording: 'director',
  webpage: 'author',
};

export function getPrimaryCreatorRole(itemType: string): string {
  return ZOTERO_PRIMARY_CREATOR_ROLES[itemType] ?? 'author';
}

function trimString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function formatCreatorName(creator: ZoteroCreatorLike): string {
  const singleName = trimString(creator.name);
  if (singleName.length > 0) {
    return singleName;
  }
  const parts: string[] = [];
  const firstName = trimString(creator.firstName);
  if (firstName.length > 0) {
    parts.push(firstName);
  }
  const lastName = trimString(creator.lastName);
  if (lastName.length > 0) {
    parts.push(lastName);
  }
  return parts.join(' ');
}

function pushUnique(target: string[], seen: Set<string>, value: string): void {
  if (value.length > 0 && !seen.has(value)) {
    seen.add(value);
    target.push(value);
  }
}

export interface ResolvedZoteroAuthors {
  readonly authors: readonly string[];
  readonly allAuthors: readonly string[];
}

export function resolveZoteroAuthors(
  itemType: string,
  creators: readonly ZoteroCreatorLike[],
): ResolvedZoteroAuthors {
  const primaryRole = getPrimaryCreatorRole(itemType).toLowerCase();
  const primary: string[] = [];
  const primarySeen = new Set<string>();
  const editors: string[] = [];
  const editorSeen = new Set<string>();
  const allAuthors: string[] = [];
  const allSeen = new Set<string>();

  for (const creator of creators) {
    const name = formatCreatorName(creator);
    if (name.length === 0) {
      continue;
    }
    pushUnique(allAuthors, allSeen, name);
    const role = trimString(creator.creatorType).toLowerCase();
    if (role === primaryRole) {
      pushUnique(primary, primarySeen, name);
    }
    if (role === 'editor') {
      pushUnique(editors, editorSeen, name);
    }
  }

  return {
    authors: primary.length > 0 ? primary : editors,
    allAuthors,
  };
}
