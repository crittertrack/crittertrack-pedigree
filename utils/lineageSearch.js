/**
 * Lineage Finder: finds animals that have a given breeder and/or animal somewhere in their pedigree.
 *
 *  - scope "own":    walk UP from every animal the user currently owns (bounded by the user's own
 *                    collection, so it is cheap even for very common ancestors).
 *  - scope "global": find the matching public animals, then walk DOWN through public descendants
 *                    (uses the sireId_public / damId_public indexes). Only animals with
 *                    isDisplay=true are ever read, so nothing private is exposed.
 *
 * Matching rules
 *  - Breeder: selected user id (breederId_public) OR typed text matched (case-insensitive, contains)
 *    against manualBreederName and the breederName / personalName of user profiles.
 *  - Animal:  exact id_public OR typed text matched against "prefix name suffix".
 *  - If both are given, the SAME ancestor must satisfy both.
 */
const { Animal, PublicAnimal, PublicProfile } = require('../database/models');

const DEFAULT_GENERATIONS = 8;
const MAX_GENERATIONS = 30; // effectively "all known"; searches stop on their own when a line runs out
const MAX_MATCHED_ANCESTORS = 2000;
const MAX_VISITED_DESCENDANTS = 20000;
const MAX_RESULTS = 500;
const MAX_MATCHES_PER_RESULT = 5;
const ID_CHUNK = 1000;

const ANIMAL_FIELDS = 'id_public prefix name suffix species gender birthDate imageUrl photoUrl breederId_public manualBreederName sireId_public damId_public';

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Escaped regex source where whitespace is flexible and every apostrophe variant is interchangeable,
// so "Plume d'argent" also finds "Plume d’argent".
const looseSource = (text) => escapeRegex(String(text).trim())
    .replace(/\s+/g, '\\s+')
    .replace(/['’‘`]/g, "['’‘`]");

const fullName = (a) => [a.prefix, a.name, a.suffix].filter(Boolean).join(' ');

// Mongo clause matching a regex source against "prefix name suffix".
const fullNameClause = (source) => ({
    $expr: {
        $regexMatch: {
            input: {
                $trim: {
                    input: {
                        $concat: [
                            { $ifNull: ['$prefix', ''] }, ' ',
                            { $ifNull: ['$name', ''] }, ' ',
                            { $ifNull: ['$suffix', ''] },
                        ],
                    },
                },
            },
            regex: source,
            options: 'i',
        },
    },
});

const chunk = (arr, size) => {
    const out = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
};

async function buildCriteria({ breederId, breederName, animalId, animalName, species }) {
    const criteria = { breederIds: new Set(), breederSource: null, breederRx: null, animalId: null, animalRx: null, species: species || null };

    if (breederId) {
        criteria.breederIds.add(String(breederId).toUpperCase());
    } else if (breederName) {
        const source = looseSource(breederName);
        criteria.breederSource = source;
        criteria.breederRx = new RegExp(source, 'i');
        const profiles = await PublicProfile.find({
            $or: [
                { breederName: { $regex: source, $options: 'i' } },
                { personalName: { $regex: source, $options: 'i' } },
            ],
        }).select('id_public').limit(50).lean();
        profiles.forEach((p) => p.id_public && criteria.breederIds.add(p.id_public));
    }

    if (animalId) criteria.animalId = String(animalId).toUpperCase();
    else if (animalName) criteria.animalRx = new RegExp(looseSource(animalName), 'i');

    criteria.hasBreeder = criteria.breederIds.size > 0 || !!criteria.breederRx;
    criteria.hasAnimal = !!(criteria.animalId || criteria.animalRx);
    return criteria;
}

function matchesCriteria(animal, c) {
    // The species filter only narrows the ANIMAL being searched for; it is applied together with
    // the animal name/id so a breeder-only search is not restricted by it.
    if (c.species && c.hasAnimal && animal.species !== c.species) return false;
    if (c.hasBreeder) {
        const byId = c.breederIds.has(animal.breederId_public);
        const byName = !!(c.breederRx && animal.manualBreederName && c.breederRx.test(animal.manualBreederName));
        if (!byId && !byName) return false;
    }
    if (c.hasAnimal) {
        if (c.animalId) {
            if (animal.id_public !== c.animalId) return false;
        } else if (!c.animalRx.test(fullName(animal))) {
            return false;
        }
    }
    return true;
}

function toMongoFilter(c) {
    const and = [];
    if (c.species && c.hasAnimal) and.push({ species: c.species });
    if (c.hasBreeder) {
        const or = [];
        if (c.breederIds.size) or.push({ breederId_public: { $in: [...c.breederIds] } });
        if (c.breederSource) or.push({ manualBreederName: { $regex: c.breederSource, $options: 'i' } });
        and.push({ $or: or });
    }
    if (c.animalId) and.push({ id_public: c.animalId });
    else if (c.animalRx) and.push(fullNameClause(c.animalRx.source));
    return { $and: and };
}

const parentIdsOf = (doc) => [doc?.sireId_public, doc?.damId_public].filter(Boolean);

// --- scope "own": ascend from the user's animals ---
async function searchOwn(userId, c, maxGenerations) {
    const roots = await Animal.find({
        creatorId: userId,
        isOwned: true,
        isStub: { $ne: true },
        archived: { $ne: true },
    }).select(ANIMAL_FIELDS).lean();

    const cache = new Map();
    roots.forEach((r) => cache.set(r.id_public, r));

    // Load ancestors generation by generation (one batched query per generation).
    let pending = new Set();
    roots.forEach((r) => parentIdsOf(r).forEach((id) => pending.add(id)));
    for (let gen = 1; gen <= maxGenerations && pending.size; gen++) {
        const toFetch = [...pending].filter((id) => !cache.has(id));
        for (const ids of chunk(toFetch, ID_CHUNK)) {
            const docs = await Animal.find({ id_public: { $in: ids } }).select(ANIMAL_FIELDS).lean();
            docs.forEach((d) => cache.set(d.id_public, d));
        }
        toFetch.forEach((id) => { if (!cache.has(id)) cache.set(id, null); }); // dangling reference
        const next = new Set();
        pending.forEach((id) => parentIdsOf(cache.get(id)).forEach((p) => next.add(p)));
        pending = next;
    }

    const entries = [];
    for (const root of roots) {
        const matches = [];
        const seen = new Set([root.id_public]);
        let frontier = [root];
        // generation 0 = the animal itself, 1 = parents, 2 = grandparents, ...
        for (let gen = 0; gen <= maxGenerations && frontier.length; gen++) {
            const next = [];
            for (const node of frontier) {
                if (matchesCriteria(node, c)) matches.push({ doc: node, generation: gen });
                parentIdsOf(node).forEach((pid) => {
                    if (seen.has(pid)) return;
                    seen.add(pid);
                    const parent = cache.get(pid);
                    if (parent) next.push(parent);
                });
            }
            frontier = next;
        }
        if (matches.length) entries.push({ doc: root, matches });
    }
    return { entries, truncated: false };
}

// --- scope "global": find matching public animals, then descend through public descendants ---
async function searchGlobal(c, maxGenerations) {
    const matched = await PublicAnimal.find({ isDisplay: true, ...toMongoFilter(c) })
        .select(ANIMAL_FIELDS)
        .limit(MAX_MATCHED_ANCESTORS + 1)
        .lean();
    let truncated = matched.length > MAX_MATCHED_ANCESTORS;
    if (truncated) matched.length = MAX_MATCHED_ANCESTORS;

    const matchDocs = new Map(matched.map((m) => [m.id_public, m]));
    // id_public -> { doc, matches: Map(matchId -> generation) }
    const found = new Map();
    let frontier = new Map(); // id -> Set of matchIds that reached it in the previous generation
    matched.forEach((m) => {
        found.set(m.id_public, { doc: m, matches: new Map([[m.id_public, 0]]) });
        frontier.set(m.id_public, new Set([m.id_public]));
    });

    for (let gen = 1; gen <= maxGenerations && frontier.size && !truncated; gen++) {
        const children = [];
        for (const ids of chunk([...frontier.keys()], ID_CHUNK)) {
            const docs = await PublicAnimal.find({
                isDisplay: true,
                $or: [{ sireId_public: { $in: ids } }, { damId_public: { $in: ids } }],
            }).select(ANIMAL_FIELDS).lean();
            children.push(...docs);
        }

        const next = new Map();
        for (const child of children) {
            for (const parentId of parentIdsOf(child)) {
                const carried = frontier.get(parentId);
                if (!carried) continue;
                for (const matchId of carried) {
                    let entry = found.get(child.id_public);
                    if (!entry) {
                        entry = { doc: child, matches: new Map() };
                        found.set(child.id_public, entry);
                    }
                    if (entry.matches.has(matchId)) continue; // already reached via a shorter path
                    entry.matches.set(matchId, gen);
                    if (!next.has(child.id_public)) next.set(child.id_public, new Set());
                    next.get(child.id_public).add(matchId);
                }
            }
        }
        frontier = next;
        if (found.size > MAX_VISITED_DESCENDANTS) truncated = true;
    }

    const entries = [...found.values()].map(({ doc, matches }) => ({
        doc,
        matches: [...matches.entries()]
            .map(([matchId, generation]) => ({ doc: matchDocs.get(matchId), generation }))
            .filter((m) => m.doc),
    }));
    return { entries, truncated };
}


async function resolveBreederNames(docs) {
    const ids = [...new Set(docs.map((d) => d.breederId_public).filter(Boolean))];
    const profiles = ids.length
        ? await PublicProfile.find({ id_public: { $in: ids } })
            .select('id_public breederName showBreederName personalName showPersonalName')
            .lean()
        : [];
    const byId = new Map(profiles.map((p) => [p.id_public, p]));
    return (doc) => {
        let name = doc.manualBreederName || null;
        const p = byId.get(doc.breederId_public);
        if (p) {
            if (p.showBreederName && p.breederName) name = p.breederName;
            else if (p.showPersonalName && p.personalName) name = p.personalName;
        }
        return name;
    };
}

const summary = (doc, breederNameOf) => ({
    id_public: doc.id_public,
    prefix: doc.prefix || null,
    name: doc.name,
    suffix: doc.suffix || null,
    species: doc.species,
    breederId_public: doc.breederId_public || null,
    breederName: breederNameOf(doc),
});

async function runLineageSearch({ scope, userId, breederId, breederName, animalId, animalName, species, generations }) {
    const maxGenerations = Math.min(Math.max(parseInt(generations, 10) || DEFAULT_GENERATIONS, 1), MAX_GENERATIONS);
    const criteria = await buildCriteria({ breederId, breederName, animalId, animalName, species });
    if (!criteria.hasBreeder && !criteria.hasAnimal) return { results: [], total: 0, truncated: false };

    const { entries, truncated: searchTruncated } = scope === 'global'
        ? await searchGlobal(criteria, maxGenerations)
        : await searchOwn(userId, criteria, maxGenerations);

    entries.forEach((e) => e.matches.sort((a, b) => a.generation - b.generation));
    entries.sort((a, b) =>
        a.matches[0].generation - b.matches[0].generation
        || fullName(a.doc).localeCompare(fullName(b.doc), undefined, { sensitivity: 'base' }));

    const total = entries.length;
    const page = entries.slice(0, MAX_RESULTS);

    const allDocs = [];
    page.forEach((e) => {
        allDocs.push(e.doc);
        e.matches.slice(0, MAX_MATCHES_PER_RESULT).forEach((m) => allDocs.push(m.doc));
    });
    const breederNameOf = await resolveBreederNames(allDocs);

    const results = page.map((e) => ({
        ...summary(e.doc, breederNameOf),
        gender: e.doc.gender || null,
        birthDate: e.doc.birthDate || null,
        imageUrl: e.doc.imageUrl || null,
        photoUrl: e.doc.photoUrl || null,
        closestGeneration: e.matches[0].generation,
        matchCount: e.matches.length,
        matches: e.matches.slice(0, MAX_MATCHES_PER_RESULT).map((m) => ({
            ...summary(m.doc, breederNameOf),
            generation: m.generation,
        })),
    }));

    return { results, total, truncated: searchTruncated || total > MAX_RESULTS };
}

// Autocomplete for the animal field: the user's own animals first, then public animals.
async function lookupAnimals(userId, query, species, limit = 8) {
    const q = String(query || '').trim();
    if (q.length < 2) return [];
    const filter = {
        $or: [
            { id_public: { $regex: `^${escapeRegex(q)}`, $options: 'i' } },
            fullNameClause(looseSource(q)),
        ],
    };
    if (species) filter.species = species;
    const fields = 'id_public prefix name suffix species gender birthDate imageUrl breederId_public manualBreederName';
    const [own, pub] = await Promise.all([
        Animal.find({ creatorId: userId, ...filter }).select(fields).limit(limit).lean(),
        PublicAnimal.find({ isDisplay: true, ...filter }).select(fields).limit(limit).lean(),
    ]);
    const seen = new Set();
    return [...own, ...pub].filter((a) => !seen.has(a.id_public) && seen.add(a.id_public)).slice(0, limit * 2);
}

module.exports = { runLineageSearch, lookupAnimals, MAX_GENERATIONS };

