'use strict';
/**
 * Backfills Animal.litterId for animals listed in a litter's offspringIds_public but missing the
 * back-reference (placeholder offspring created before the litter routes started setting it).
 *
 *  - Only sets litterId where it is empty. Never overwrites an existing, different litterId.
 *  - Animals listed in more than one litter are reported and skipped (needs a human decision).
 *  - DRY RUN unless --confirm is passed.
 *
 *   node scripts/backfill-offspring-litter-links.js            # preview
 *   node scripts/backfill-offspring-litter-links.js --confirm  # write
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), override: true });
const mongoose = require('mongoose');

const confirm = process.argv.includes('--confirm');

(async () => {
    await mongoose.connect(process.env.MONGODB_URI);
    const db = mongoose.connection.db;
    const litters = await db.collection('litters')
        .find({ offspringIds_public: { $exists: true, $ne: [] } })
        .project({ _id: 1, litter_id_public: 1, offspringIds_public: 1 })
        .toArray();

    // animal id_public -> litters that list it
    const owners = new Map();
    for (const l of litters) {
        for (const id of new Set(l.offspringIds_public || [])) {
            if (!owners.has(id)) owners.set(id, []);
            owners.get(id).push(l);
        }
    }

    const animals = await db.collection('animals')
        .find({ id_public: { $in: [...owners.keys()] } })
        .project({ id_public: 1, litterId: 1 })
        .toArray();
    const byId = new Map(animals.map(a => [a.id_public, a]));

    const toSet = [];
    const conflicts = [];
    const mismatched = [];
    let missingAnimals = 0;
    let alreadyOk = 0;

    for (const [id, ls] of owners) {
        const animal = byId.get(id);
        if (!animal) { missingAnimals++; continue; }
        if (ls.length > 1) { conflicts.push({ id, litters: ls.map(l => l.litter_id_public) }); continue; }
        const litter = ls[0];
        if (!animal.litterId) toSet.push({ id, litter });
        else if (String(animal.litterId) === String(litter._id)) alreadyOk++;
        else mismatched.push({ id, has: String(animal.litterId), listedIn: litter.litter_id_public });
    }

    console.log(`litters with offspring: ${litters.length} | listed animals: ${owners.size}`);
    console.log(`already linked correctly: ${alreadyOk} | to backfill: ${toSet.length}`);
    console.log(`listed in 2+ litters (skipped): ${conflicts.length} | litterId points elsewhere (skipped): ${mismatched.length} | animal record missing: ${missingAnimals}`);
    toSet.slice(0, 10).forEach(({ id, litter }) => console.log(`  would link ${id} -> ${litter.litter_id_public}`));
    conflicts.slice(0, 10).forEach(c => console.log(`  CONFLICT ${c.id} in ${c.litters.join(', ')}`));
    mismatched.slice(0, 10).forEach(m => console.log(`  MISMATCH ${m.id}: litterId=${m.has}, listed in ${m.listedIn}`));

    if (!confirm) { console.log('DRY RUN - nothing written. Re-run with --confirm.'); return; }

    // Group by litter so it's one updateMany per litter; the litterId-empty filter keeps it safe.
    const byLitter = new Map();
    for (const { id, litter } of toSet) {
        if (!byLitter.has(String(litter._id))) byLitter.set(String(litter._id), { litter, ids: [] });
        byLitter.get(String(litter._id)).ids.push(id);
    }
    let modified = 0;
    for (const { litter, ids } of byLitter.values()) {
        const res = await db.collection('animals').updateMany(
            { id_public: { $in: ids }, $or: [{ litterId: null }, { litterId: { $exists: false } }] },
            { $set: { litterId: litter._id } }
        );
        modified += res.modifiedCount;
    }
    console.log(`Updated ${modified} animals.`);
})().catch(e => { console.error('FATAL', e.message); process.exitCode = 1; }).finally(() => mongoose.disconnect());
