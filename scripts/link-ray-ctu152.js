'use strict';
/**
 * One-time: link CTU2's contact named "Ray" to CTU152 (sets contact.linkedCTUID).
 * Dry run by default; pass --apply to write.
 *   node scripts/link-ray-ctu152.js
 *   node scripts/link-ray-ctu152.js --apply
 */
require('dotenv').config();
const mongoose = require('mongoose');
const { connectDB } = require('../database/db_service');
const { User } = require('../database/models');
const Contact = require('../database/contactModel');

const OWNER = 'CTU2';
const TARGET = 'CTU152';
const NAME = 'Ray';
const APPLY = process.argv.includes('--apply');
const norm = s => String(s || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();

(async () => {
    await connectDB(process.env.MONGODB_URI);
    try {
        const users = await User.find({}).select('_id id_public personalName breederName').lean();
        const me = users.find(u => norm(u.id_public) === OWNER);
        const target = users.find(u => norm(u.id_public) === TARGET);
        if (!me) throw new Error(`Owner ${OWNER} not found`);
        if (!target) throw new Error(`Target user ${TARGET} not found`);
        console.log(`Target ${target.id_public}: ${target.personalName || ''} / ${target.breederName || ''}`);

        const contacts = await Contact.find({ userId: me._id }).lean();
        const nameRe = new RegExp(`^\\s*${NAME}\\s*$`, 'i');
        const hits = contacts.filter(c => nameRe.test(c.personalName || '') || nameRe.test(c.breederName || ''));
        console.log(`Contacts named "${NAME}" on ${OWNER}: ${hits.length}`);
        hits.forEach(c => console.log(JSON.stringify({ _id: c._id, personalName: c.personalName, breederName: c.breederName, linkedCTUID: c.linkedCTUID })));

        if (hits.length !== 1) throw new Error('Expected exactly one matching contact; aborting.');
        const contact = hits[0];
        if (contact.linkedCTUID && norm(contact.linkedCTUID) === TARGET) {
            console.log('Already linked. Nothing to do.');
            return;
        }
        const other = contacts.find(c => String(c._id) !== String(contact._id) && norm(c.linkedCTUID) === TARGET);
        if (other) console.warn(`WARNING: another contact (${other._id}, ${other.personalName}) is already linked to ${TARGET}.`);

        if (!APPLY) {
            console.log(`DRY RUN: would set linkedCTUID ${contact.linkedCTUID || null} -> ${TARGET}. Re-run with --apply.`);
            return;
        }
        const r = await Contact.updateOne({ _id: contact._id, userId: me._id }, { $set: { linkedCTUID: TARGET, updatedAt: new Date() } });
        console.log(`Updated: matched ${r.matchedCount}, modified ${r.modifiedCount}`);
    } finally {
        await mongoose.disconnect();
    }
})().catch(e => { console.error(e.message); process.exit(1); });
