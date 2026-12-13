const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const { addLitter, adoptLitter, getUsersLitters, getLittersForAnimal, updateLitter } = require('../database/db_service');
const { logUserActivity, USER_ACTIONS } = require('../utils/userActivityLogger');
const { Animal, User, Notification, Litter, PublicAnimal } = require('../database/models');
const { syncParentReproStatus } = require('../utils/reproStatusSync');
const {
    applyAutoWeaningOnCreate, applyAutoWeaningOnUpdate,
    applyAutoDueDateOnCreate, applyAutoDueDateOnUpdate,
    applyAutoDueDateOnPregnancy,
    getAutoCalcPrefs,
} = require('../utils/autoWeaningDate');
const r2 = require('../storage/r2_client');

// "Born, birth date unknown": a plain born entry with no birth date (see utils/unknownBirth.js).
const { normaliseUnknownBirth, isUnknownBirth } = require('../utils/unknownBirth');
const { checkDamAliveAtBirth } = require('../utils/damAliveAtBirth');
// This router requires authMiddleware to be applied in index.js

// --- Multer setup for litter image uploads ---
const imageFileFilter = (req, file, cb) => {
    if (file.mimetype === 'image/png' || file.mimetype === 'image/jpeg') {
        cb(null, true);
    } else {
        cb(new Error('Only PNG and JPEG images are allowed'), false);
    }
};
const litterUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 500 * 1024 },
    fileFilter: imageFileFilter,
});

// --- Offspring <-> litter link helpers ---

/** Animals in `ids` that already belong to a litter other than `exceptLitterId` (null = any litter). */
const findAnimalsInOtherLitters = async (ids, exceptLitterId = null) => {
    const wanted = [...new Set((ids || []).filter(Boolean))];
    if (!wanted.length) return [];
    const query = { offspringIds_public: { $in: wanted } };
    if (exceptLitterId) query._id = { $ne: exceptLitterId };
    const others = await Litter.find(query).select('litter_id_public offspringIds_public').lean();
    const taken = [];
    for (const other of others) {
        for (const id of other.offspringIds_public || []) {
            if (wanted.includes(id)) taken.push({ id_public: id, litter_id_public: other.litter_id_public });
        }
    }
    return taken;
};

const alreadyLinkedMessage = (taken) =>
    `Already linked to another litter: ${taken.map(t => `${t.id_public} (${t.litter_id_public})`).join(', ')}.`;

/** Keep Animal.litterId pointing at the litter that lists the animal (and clear it when removed). */
const syncAnimalLitterLinks = async (litter, previousIds = []) => {
    try {
        const current = [...new Set(litter.offspringIds_public || [])];
        const removed = (previousIds || []).filter(id => !current.includes(id));
        if (current.length) await Animal.updateMany({ id_public: { $in: current } }, { $set: { litterId: litter._id } });
        if (removed.length) await Animal.updateMany({ id_public: { $in: removed }, litterId: litter._id }, { $set: { litterId: null } });
    } catch (err) {
        console.error('Warning: failed to sync offspring litter links:', err);
    }
};

// --- Litter Route Controllers (PROTECTED) ---

// POST /api/litters
// 1. Registers a new litter under the logged-in user.
router.post('/', async (req, res) => {
    try {
        // req.user is added by authMiddleware and contains the user's backend _id
        const appUserId_backend = req.user.id; 
        // Auto-set weaningDate = birthDate + species' weaning age
        // and expectedDueDate = matingDate + species' gestation see
        // utils/autoWeaningDate.js so the weaning and birth-due reminders fire without
        // anyone typing the dates.
        // Each auto-calculation can be switched off separately from the Litter Management header.
        const autoCalc = await getAutoCalcPrefs(appUserId_backend);
        const litterData = { ...req.body };
        normaliseUnknownBirth(litterData);
        // A dam can't give birth after she has died.
        const damProblem = await checkDamAliveAtBirth(litterData);
        if (damProblem) return res.status(400).json({ message: damProblem });
        // Born with an unknown birth date: no weaning/due dates are auto-filled.
        const unknownBirth = isUnknownBirth(litterData);
        if (autoCalc.weaning && !unknownBirth) await applyAutoWeaningOnCreate(litterData, req.user.id_public);
        if (autoCalc.dueDate && !unknownBirth) await applyAutoDueDateOnCreate(litterData, req.user.id_public);

        // An animal can only belong to one litter.
        if (Array.isArray(litterData.offspringIds_public) && litterData.offspringIds_public.length) {
            const taken = await findAnimalsInOtherLitters(litterData.offspringIds_public);
            if (taken.length) return res.status(409).json({ message: alreadyLinkedMessage(taken), alreadyLinked: taken });
        }

        const newLitter = await addLitter(appUserId_backend, litterData);
        await syncAnimalLitterLinks(newLitter);

        // Auto-sync sire/dam reproductive flags (planned/mating/pregnant/nursing) based on litters.
        try {
            await syncParentReproStatus(appUserId_backend, [newLitter.sireId_public, newLitter.damId_public]);
        } catch (reproSyncErr) {
            console.error('Warning: failed to sync parent reproductive status:', reproSyncErr);
        }

        // Log user activity
        logUserActivity({
            userId: appUserId_backend,
            id_public: req.user.id_public,
            action: USER_ACTIONS.LITTER_CREATE,
            targetType: 'litter',
            targetId: newLitter._id,
            details: { birthDate: litterData.birthDate, numberBorn: litterData.numberBorn },
            ipAddress: req.ip,
            userAgent: req.get('User-Agent')
        });

        // Sync count fields to any breeding records already referencing this CTL ID
        try {
            const ctlId = newLitter.litter_id_public;
            const syncFields = {
                litterSizeBorn: newLitter.litterSizeBorn ?? newLitter.numberBorn ?? null,
                litterSizeWeaned: newLitter.litterSizeWeaned ?? null,
                stillbornCount: newLitter.stillbornCount ?? null,
                lossesCount: newLitter.lossesCount ?? null,
                maleStillbornCount: newLitter.maleStillbornCount ?? null,
                femaleStillbornCount: newLitter.femaleStillbornCount ?? null,
                unknownStillbornCount: newLitter.unknownStillbornCount ?? null,
                maleLossesCount: newLitter.maleLossesCount ?? null,
                femaleLossesCount: newLitter.femaleLossesCount ?? null,
                unknownLossesCount: newLitter.unknownLossesCount ?? null,
            };
            const parentIds = [newLitter.sireId_public, newLitter.damId_public].filter(Boolean);
            if (ctlId && parentIds.length) {
                const breedingRecordUpdate = { $set: {
                    'breedingRecords.$[rec].litterSizeBorn': syncFields.litterSizeBorn,
                    'breedingRecords.$[rec].litterSizeWeaned': syncFields.litterSizeWeaned,
                    'breedingRecords.$[rec].stillbornCount': syncFields.stillbornCount,
                    'breedingRecords.$[rec].lossesCount': syncFields.lossesCount,
                }};
                const arrayFilters = { arrayFilters: [{ 'rec.litterId': ctlId }] };
                await Animal.updateMany(
                    { id_public: { $in: parentIds }, 'breedingRecords.litterId': ctlId },
                    breedingRecordUpdate,
                    arrayFilters
                );
                // Keep PublicAnimal's mirrored breedingRecords in sync too (no-ops for non-public animals).
                await PublicAnimal.updateMany(
                    { id_public: { $in: parentIds }, 'breedingRecords.litterId': ctlId },
                    breedingRecordUpdate,
                    arrayFilters
                );
            }
        } catch (syncErr) {
            console.error('Warning: failed to sync new litter counts to breeding records:', syncErr);
        }

        res.status(201).json({
            message: 'Litter registered successfully!',
            litterId_backend: newLitter._id,
            litter_id_public: newLitter.litter_id_public
        });

        // Notify owners of sire/dam if they are a different user (fire-and-forget)
        (async () => {
            try {
                const currentUserId = appUserId_backend.toString();
                const creatorLabel = req.user.breederName || req.user.displayName || req.user.username;
                const creatorName = creatorLabel ? `${creatorLabel} (${req.user.id_public})` : req.user.id_public;
                const parentRoles = [
                    { id_public: litterData.sireId_public, role: 'sire' },
                    { id_public: litterData.damId_public, role: 'dam' }
                ];
                for (const { id_public, role } of parentRoles) {
                    if (!id_public) continue;
                    const animal = await Animal.findOne({ id_public }).select('creatorId creatorId_public name species imageUrl photoUrl').lean();
                    if (!animal || !animal.creatorId) continue;
                    if (animal.creatorId.toString() === currentUserId) continue; // it's the creator's own animal
                    const ownerUser = await User.findById(animal.creatorId).select('_id id_public').lean();
                    if (!ownerUser) continue;
                    await Notification.create({
                        userId: ownerUser._id,
                        userId_public: ownerUser.id_public,
                        type: 'litter_assignment',
                        status: 'pending',
                        read: false,
                        requestedBy_id: appUserId_backend,
                        requestedBy_public: req.user.id_public,
                        requestedBy_name: creatorName,
                        animalId_public: id_public,
                        animalName: animal.name,
                        animalImageUrl: animal.imageUrl || animal.photoUrl || '',
                        parentType: role,
                        message: `Your ${role === 'sire' ? 'male' : 'female'} "${animal.name}" (${id_public}) was assigned as a ${role} in a new litter (${newLitter.litter_id_public}) created by ${creatorName}.`,
                        metadata: {
                            litterId_public: newLitter.litter_id_public,
                            role,
                            creatorId_public: req.user.id_public,
                            creatorName,
                        }
                    });
                }
            } catch (notifErr) {
                console.error('Warning: failed to send litter assignment notifications:', notifErr);
            }
        })();
    } catch (error) {
        if (error.code === 'DUPLICATE_LITTER') {
            return res.status(409).json({ message: error.message, duplicate: error.duplicate });
        }
        console.error('Error registering litter:', error);
        res.status(500).json({ message: 'Internal server error during litter registration.' });
    }
});


// POST /api/litters/:litterId_backend/adopt
// Links an existing litter (created by another user for the same pairing) into the requesting
// user's own Litter Management instead of creating a duplicate record. Full edit rights are
// granted alongside the original creator; only the creator can delete the litter.
router.post('/:litterId_backend/adopt', async (req, res) => {
    try {
        const appUserId_backend = req.user.id;
        const litter = await adoptLitter(appUserId_backend, req.params.litterId_backend);
        res.status(200).json({ message: 'Litter adopted into your Litter Management!', litter });
    } catch (error) {
        console.error('Error adopting litter:', error);
        if (error.message.includes('not found')) {
            return res.status(404).json({ message: error.message });
        }
        res.status(500).json({ message: 'Internal server error while adopting litter.' });
    }
});


// GET /api/litters/for-animal/:id_public
// Returns litters (registered by ANY user) that reference this animal as sire or dam 
// lets an owner see planned matings/litters other users created using their animal.
// Non-owners only see litters the litter's own creator has marked isDisplayLitter (public),
// so a private litter management record never leaks to anyone besides its owner.
router.get('/for-animal/:id_public', async (req, res) => {
    try {
        const appUserId_backend = req.user.id;
        const { id_public } = req.params;

        const animal = await Animal.findOne({ id_public }).select('creatorId').lean();
        if (!animal) {
            return res.status(404).json({ message: 'Animal not found.' });
        }
        const isOwner = animal.creatorId && animal.creatorId.toString() === appUserId_backend.toString();

        let litters = await getLittersForAnimal(id_public);
        if (!isOwner) {
            litters = litters.filter(l => l.isDisplayLitter === true);
        }
        res.status(200).json(litters);
    } catch (error) {
        console.error('Error fetching litters for animal:', error);
        res.status(500).json({ message: 'Internal server error while fetching litters for animal.' });
    }
});

// GET /api/litters/:id_public/offspring
// Returns all offspring animals for a litter with display-safe fields.
// Private animals (isDisplay: false) are included with isPrivate: true flag.
router.get('/:id_public/offspring', async (req, res) => {
    try {
        const { Litter, Animal } = require('../database/models');
        const litter = await Litter.findOne({ litter_id_public: req.params.id_public })
            .select('offspringIds_public sireId_public damId_public')
            .lean();
        if (!litter) return res.status(404).json({ message: 'Litter not found.' });
        const ids = litter.offspringIds_public || [];
        if (!ids.length) return res.status(200).json([]);
        const animals = await Animal.find(
            { id_public: { $in: ids } }
        ).lean();
        // Preserve the order animals were added to the litter (offspringIds_public order)
        const idIndex = new Map(ids.map((id, i) => [id, i]));
        animals.sort((a, b) => (idIndex.get(a.id_public) ?? Infinity) - (idIndex.get(b.id_public) ?? Infinity));
        // Inject litter's parent IDs as fallback for any offspring whose DB links were wiped
        const litterSireId = litter.sireId_public || null;
        const litterDamId = litter.damId_public || null;
        const enriched = animals.map(a => ({
            ...a,
            sireId_public: a.sireId_public || litterSireId,
            damId_public: a.damId_public || litterDamId,
        }));
        res.status(200).json(enriched);
    } catch (error) {
        console.error('Error fetching litter offspring:', error);
        res.status(500).json({ message: 'Internal server error.' });
    }
});

// GET /api/litters/:id_public/genetics-summary
// Pedigree-derived genetics data is calculated only when the genetics tab is opened.
router.get('/:id_public/genetics-summary', async (req, res) => {
    try {
        const litter = await Litter.findOne({ litter_id_public: req.params.id_public })
            .select('sireId_public damId_public')
            .lean();
        if (!litter) return res.status(404).json({ message: 'Litter not found.' });

        let commonAncestors = [];
        let pedigreeGenerations = 0;
        if (litter.sireId_public && litter.damId_public) {
            const parentIds = [litter.sireId_public, litter.damId_public];
            const select = 'id_public name prefix suffix gender imageUrl photoUrl species creatorId birthDate deceasedDate color coat earset markings eyeColor body inbreedingCoefficient avgKinship sireId_public damId_public';
            const [animals, publicAnimals] = await Promise.all([
                Animal.find({ id_public: { $in: parentIds } }).select(select).lean(),
                PublicAnimal.find({ id_public: { $in: parentIds } }).select(select).lean(),
            ]);
            const byId = new Map([...animals, ...publicAnimals].map(animal => [animal.id_public, animal]));
            const fetchAnimal = async (id) => byId.get(id)
                || await Animal.findOne({ id_public: id }).lean()
                || await PublicAnimal.findOne({ id_public: id }).lean();
            const { analyzePairing } = require('../utils/inbreeding');
            const result = await analyzePairing(litter.sireId_public, litter.damId_public, fetchAnimal, 20);
            if (result) {
                pedigreeGenerations = result.pedigreeGenerations || 0;
                commonAncestors = (result.ancestors || []).map(ancestor => ({
                    id_public: ancestor.ancestorId,
                    name: ancestor.name,
                    generations: Math.max(ancestor.sireGeneration || 0, ancestor.damGeneration || 0),
                    occurrences: ancestor.occurrences,
                    contribution: (ancestor.contributionPct || 0) / 100,
                    contribution_pct: ancestor.contributionPct,
                }));
            }
        }
        res.status(200).json({ commonAncestors, pedigreeGenerations });
    } catch (error) {
        console.error('Error fetching litter genetics summary:', error);
        res.status(500).json({ message: 'Internal server error while fetching litter genetics.' });
    }
});

// GET /api/litters/:id_public/gallery
// Gallery image metadata is loaded on demand, separate from the litter overview.
router.get('/:id_public/gallery', async (req, res) => {
    try {
        const litter = await Litter.findOne({ litter_id_public: req.params.id_public }).select('images').lean();
        if (!litter) return res.status(404).json({ message: 'Litter not found.' });
        res.status(200).json(Array.isArray(litter.images) ? litter.images : []);
    } catch (error) {
        console.error('Error fetching litter gallery:', error);
        res.status(500).json({ message: 'Internal server error while fetching litter gallery.' });
    }
});

// GET /api/litters/:id_public/confirmed-offspring-traits
// Returns the percentage of linked offspring with each recorded appearance trait.
router.get('/:id_public/confirmed-offspring-traits', async (req, res) => {
    try {
        const { Litter, Animal } = require('../database/models');
        const litter = await Litter.findOne({ litter_id_public: req.params.id_public }).lean();
        if (!litter) return res.status(404).json({ message: 'Litter not found.' });

        const offspringIds = [...new Set(litter.offspringIds_public || [])];
        if (!offspringIds.length) {
            return res.status(200).json([]);
        }

        const offspringAnimals = await Animal.find({
            id_public: { $in: offspringIds }
        }).lean();
        const fields = [
            ['color', 'Color'],
            ['markings', 'Markings'],
            ['coat', 'Coat'],
            ['earset', 'Earset'],
            ['eyeColor', 'Eye color'],
            ['body', 'Body'],
        ];
        const traitCounts = new Map();

        for (const animal of offspringAnimals) {
            const animalTraits = new Set();
            for (const [field, label] of fields) {
                const value = animal[field];
                if (typeof value !== 'string' || !value.trim()) continue;
                const trait = `${label}: ${value.trim()}`;
                animalTraits.add(trait.toLowerCase());
                if (!traitCounts.has(trait.toLowerCase())) {
                    traitCounts.set(trait.toLowerCase(), { trait, count: 0 });
                }
            }
            for (const key of animalTraits) {
                traitCounts.get(key).count += 1;
            }
        }

        const result = Array.from(traitCounts.values())
            .map(({ trait, count }) => ({
                trait,
                percentage: Math.round((count / offspringIds.length) * 100),
            }))
            .sort((a, b) => b.percentage - a.percentage || a.trait.localeCompare(b.trait));
        res.status(200).json(result);
    } catch (error) {
        console.error('Error fetching confirmed offspring traits:', error);
        res.status(500).json({ message: 'Internal server error.' });
    }
});

// GET /api/litters/:id_public
// Gets a single litter by its public ID (any authenticated user can fetch).
router.get('/:id_public', async (req, res) => {
    try {
        const { Litter } = require('../database/models');
        const overviewRequest = req.query.view === 'overview';
        const litterQuery = Litter.findOne({ litter_id_public: req.params.id_public });
        if (overviewRequest) litterQuery.select('-images');
        const litter = await litterQuery.lean();
        if (!litter) return res.status(404).json({ message: 'Litter not found.' });

        // Additive: resolve sire/dam to safe display fields (same shape as GET /api/litters).
        const parentIds = [litter.sireId_public, litter.damId_public].filter(Boolean);
        // The full-page litter details view also shows each parent's variety, age and own COI.
        const SELECT = `id_public name prefix suffix gender imageUrl photoUrl species creatorId birthDate deceasedDate color coat earset markings eyeColor body inbreedingCoefficient ${overviewRequest ? '' : 'geneticCode'} avgKinship sireId_public damId_public`;
        const [anyAnimals, publicAnimals] = parentIds.length
            ? await Promise.all([
                Animal.find({ id_public: { $in: parentIds } }).select(SELECT).lean(),
                PublicAnimal.find({ id_public: { $in: parentIds } }).select(SELECT).lean(),
            ])
            : [[], []];
        const anyMap = new Map(anyAnimals.map(a => [a.id_public, a]));
        const publicMap = new Map(publicAnimals.map(a => [a.id_public, a]));
        const getParent = (id) => (id && (anyMap.get(id) || publicMap.get(id))) || null;
        if (overviewRequest) {
            return res.status(200).json({ ...litter, sire: getParent(litter.sireId_public), dam: getParent(litter.damId_public) });
        }

        let commonAncestors = [];
        let actualDepth = 0;
        if (litter.sireId_public && litter.damId_public) {
            try {
                const { analyzePairing } = require('../utils/inbreeding');
                const fetchAnimal = async (id) => (
                    (id && (anyMap.get(id) || publicMap.get(id))) ||
                    (await Animal.findOne({ id_public: id }).lean()) ||
                    (await PublicAnimal.findOne({ id_public: id }).lean())
                );
                const result = await analyzePairing(litter.sireId_public, litter.damId_public, fetchAnimal, 20);
                if (result) {
                    actualDepth = result.pedigreeGenerations || 0;
                    commonAncestors = (result.ancestors || []).map(ancestor => ({
                        id_public: ancestor.ancestorId,
                        name: ancestor.name,
                        generations: Math.max(ancestor.sireGeneration || 0, ancestor.damGeneration || 0),
                        occurrences: ancestor.occurrences,
                        contribution: (ancestor.contributionPct || 0) / 100,
                        contribution_pct: ancestor.contributionPct,
                    }));
                }
            } catch (error) {
                // Log but don't fail the request - partial results are okay
                console.error('Error calculating litter pedigree summary:', error);
            }
        }
        res.status(200).json({
            ...litter,
            sire: getParent(litter.sireId_public),
            dam: getParent(litter.damId_public),
            commonAncestors,
            pedigreeGenerations: actualDepth,
        });
    } catch (error) {
        console.error('Error fetching litter by id_public:', error);
        res.status(500).json({ message: 'Internal server error while fetching litter.' });
    }
});

// GET /api/litters
// 2. Gets all litters for the logged-in user (private list).
router.get('/', async (req, res) => {
    try {
        const appUserId_backend = req.user.id;
        
        const litters = await getUsersLitters(appUserId_backend);

        res.status(200).json(litters);
    } catch (error) {
        console.error('Error fetching user litters:', error);
        res.status(500).json({ message: 'Internal server error while fetching litters.' });
    }
});


// PUT /api/litters/:id_backend
// 3. Updates an existing litter's record.
router.put('/:id_backend', async (req, res) => {
    try {
        const appUserId_backend = req.user.id;
        const litterId_backend = req.params.id_backend;
        const updates = req.body; // Updates object

        const priorLitter = await Litter.findOne({ _id: litterId_backend, $or: [{ creatorId: appUserId_backend }, { linkedOwners: appUserId_backend }] })
            .select('sireId_public damId_public birthDate birthDateUnknown weaningDate weaningConfirmed matingDate expectedDueDate pregnancyLost offspringIds_public')
            .lean();

        // An animal can only belong to one litter.
        if (Array.isArray(updates.offspringIds_public) && updates.offspringIds_public.length) {
            const taken = await findAnimalsInOtherLitters(updates.offspringIds_public, litterId_backend);
            if (taken.length) return res.status(409).json({ message: alreadyLinkedMessage(taken), alreadyLinked: taken });
        }

        normaliseUnknownBirth(updates);

        // A dam can't give birth after she has died (only checked when this save sets the birth date or dam).
        const damProblem = await checkDamAliveAtBirth(updates, priorLitter);
        if (damProblem) return res.status(400).json({ message: damProblem });

        // Keep weaningDate = birthDate + the species' weaning age, and
        // expectedDueDate = matingDate + the species' gestation, in sync. Hand-entered
        // values and "Wean Today" confirmations are never overwritten see
        // utils/autoWeaningDate.js. (Both mutate `updates` in place.)
        const autoCalc = await getAutoCalcPrefs(appUserId_backend);
        const unknownBirth = isUnknownBirth(updates, priorLitter);
        if (autoCalc.weaning && !unknownBirth) await applyAutoWeaningOnUpdate(updates, priorLitter, req.user.id_public);
        if (autoCalc.dueDate && !unknownBirth) await applyAutoDueDateOnPregnancy(updates, priorLitter, req.user.id_public);
        if (autoCalc.dueDate && !unknownBirth) await applyAutoDueDateOnUpdate(updates, priorLitter, req.user.id_public);

        const updatedLitter = await updateLitter(appUserId_backend, litterId_backend, updates);

        if (Array.isArray(updates.offspringIds_public)) {
            await syncAnimalLitterLinks(updatedLitter, priorLitter?.offspringIds_public);
            const linkedIds = new Set(updates.offspringIds_public);
            let clearedImageAssociation = false;
            updatedLitter.images.forEach(image => {
                if (image.offspringId_public && !linkedIds.has(image.offspringId_public)) {
                    image.offspringId_public = null;
                    clearedImageAssociation = true;
                }
            });
            if (clearedImageAssociation) await updatedLitter.save();
        }

        // Recompute reproductive flags for both old and new parents (covers parent changes/removals,
        // as well as birthDate/weaningDate/pregnancyDate transitions edited via any UI).
        try {
            await syncParentReproStatus(appUserId_backend, [
                priorLitter?.sireId_public,
                priorLitter?.damId_public,
                updatedLitter?.sireId_public,
                updatedLitter?.damId_public,
            ]);
        } catch (reproSyncErr) {
            console.error('Warning: failed to sync parent reproductive status on litter update:', reproSyncErr);
        }

        // Log user activity
        logUserActivity({
            userId: appUserId_backend,
            id_public: req.user.id_public,
            action: USER_ACTIONS.LITTER_UPDATE,
            targetType: 'litter',
            targetId: litterId_backend,
            details: { fieldsUpdated: Object.keys(updates) },
            ipAddress: req.ip,
            userAgent: req.get('User-Agent')
        });

        // Sync count fields back to breeding records on sire and dam
        try {
            const ctlId = updatedLitter.litter_id_public;
            const syncFields = {
                litterSizeBorn: updatedLitter.litterSizeBorn ?? updatedLitter.numberBorn ?? null,
                litterSizeWeaned: updatedLitter.litterSizeWeaned ?? null,
                stillbornCount: updatedLitter.stillbornCount ?? null,
                lossesCount: updatedLitter.lossesCount ?? null,
            };
            const parentIds = [updatedLitter.sireId_public, updatedLitter.damId_public].filter(Boolean);
            if (ctlId && parentIds.length) {
                const breedingRecordUpdate = { $set: {
                    'breedingRecords.$[rec].litterSizeBorn': syncFields.litterSizeBorn,
                    'breedingRecords.$[rec].litterSizeWeaned': syncFields.litterSizeWeaned,
                    'breedingRecords.$[rec].stillbornCount': syncFields.stillbornCount,
                    'breedingRecords.$[rec].lossesCount': syncFields.lossesCount,
                }};
                const arrayFilters = { arrayFilters: [{ 'rec.litterId': ctlId }] };
                await Animal.updateMany(
                    { id_public: { $in: parentIds }, 'breedingRecords.litterId': ctlId },
                    breedingRecordUpdate,
                    arrayFilters
                );
                // Keep PublicAnimal's mirrored breedingRecords in sync too (no-ops for non-public animals).
                await PublicAnimal.updateMany(
                    { id_public: { $in: parentIds }, 'breedingRecords.litterId': ctlId },
                    breedingRecordUpdate,
                    arrayFilters
                );
            }
        } catch (syncErr) {
            console.error('Warning: failed to sync litter counts to breeding records:', syncErr);
        }

        res.status(200).json({
            message: 'Litter updated successfully!',
            litter: updatedLitter
        });
    } catch (error) {
        console.error('Error updating litter:', error);
        // Use 404 if the litter isn't found or doesn't belong to the user
        if (error.message.includes("not found") || error.message.includes("does not own")) {
            return res.status(404).json({ message: error.message });
        }
        res.status(500).json({ message: 'Internal server error during litter update.' });
    }
});

// DELETE /api/litters/:id_backend
// 4. Deletes a litter record.
router.delete('/:id_backend', async (req, res) => {
    try {
        const appUserId_backend = req.user.id;
        const litterId_backend = req.params.id_backend;

        const { Litter } = require('../database/models');
        
        const litter = await Litter.findOne({ _id: litterId_backend, creatorId: appUserId_backend });
        
        if (!litter) {
            return res.status(404).json({ message: 'Litter not found or does not belong to user.' });
        }

        await Litter.deleteOne({ _id: litterId_backend });

        // Recompute reproductive flags for the (former) sire and dam.
        try {
            await syncParentReproStatus(appUserId_backend, [litter.sireId_public, litter.damId_public]);
        } catch (reproSyncErr) {
            console.error('Warning: failed to sync parent reproductive status on litter delete:', reproSyncErr);
        }

        // Log user activity
        logUserActivity({
            userId: appUserId_backend,
            id_public: req.user.id_public,
            action: USER_ACTIONS.LITTER_DELETE,
            targetType: 'litter',
            targetId: litterId_backend,
            ipAddress: req.ip,
            userAgent: req.get('User-Agent')
        });

        res.status(200).json({ message: 'Litter deleted successfully!' });
    } catch (error) {
        console.error('Error deleting litter:', error);
        res.status(500).json({ message: 'Internal server error during litter deletion.' });
    }
});


// Wrap the multer middleware so its errors become readable JSON. Without this, multer
// rejects oversized/unsupported files BEFORE the route handler runs, Express emits an HTML
// 500 with no body, and the client can only show a generic "Failed to upload image".
const litterImageUpload = (req, res, next) =>
    litterUpload.single('image')(req, res, (err) => {
        if (!err) return next();
        if (err.code === 'LIMIT_FILE_SIZE') {
            return res.status(413).json({ message: 'Image too large (maximum 500 KB). Please pick a smaller image or crop it first.' });
        }
        return res.status(400).json({ message: err.message || 'Invalid image file' });
    });

const parseLitterImageMetadata = (body, litter) => {
    const metadata = {};
    if (body.caption !== undefined) {
        if (typeof body.caption !== 'string' || body.caption.length > 240) {
            return { error: 'Caption must be 240 characters or fewer.' };
        }
        metadata.caption = body.caption.trim();
    }
    if (body.captureDate !== undefined) {
        if (typeof body.captureDate !== 'string' || (body.captureDate && !/^\d{4}-\d{2}-\d{2}$/.test(body.captureDate))) {
            return { error: 'Capture date must use YYYY-MM-DD format.' };
        }
        if (body.captureDate) {
            const parsedDate = new Date(`${body.captureDate}T00:00:00.000Z`);
            if (Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== body.captureDate) {
                return { error: 'Capture date is invalid.' };
            }
        }
        metadata.captureDate = body.captureDate;
    }
    if (body.offspringId_public !== undefined) {
        const offspringId = typeof body.offspringId_public === 'string' ? body.offspringId_public.trim() : null;
        if (offspringId && !(litter.offspringIds_public || []).includes(offspringId)) {
            return { error: 'Selected animal is not linked to this litter.' };
        }
        metadata.offspringId_public = offspringId || null;
    }
    if (body.isCover !== undefined) {
        if (![true, false, 'true', 'false'].includes(body.isCover)) {
            return { error: 'Cover selection must be true or false.' };
        }
        metadata.isCover = body.isCover === true || body.isCover === 'true';
    }
    return { metadata };
};

// POST /api/litters/:id_backend/images
// Upload one image to a litter (max 5). Works at any stage planned, mated or born.
router.post('/:id_backend/images', litterImageUpload, async (req, res) => {
    try {
        const litter = await Litter.findById(req.params.id_backend);
        if (!litter) return res.status(404).json({ message: 'Litter not found' });
        if (String(litter.creatorId) !== String(req.user.id) && !litter.linkedOwners.some(id => String(id) === String(req.user.id))) {
            return res.status(403).json({ message: 'Not your litter' });
        }
        if ((litter.images || []).length >= 5) {
            return res.status(400).json({ message: 'Maximum of 5 images per litter' });
        }
        if (!req.file) return res.status(400).json({ message: 'No image file provided' });
        const parsedMetadata = parseLitterImageMetadata(req.body, litter);
        if (parsedMetadata.error) return res.status(400).json({ message: parsedMetadata.error });

        const ext = req.file.mimetype === 'image/png' ? '.png' : '.jpg';
        const key = `litters/${litter._id}/${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`;

        const imageUrl = await r2.uploadBuffer(key, req.file.buffer, req.file.mimetype);
        const metadata = parsedMetadata.metadata;
        const isFirstImage = (litter.images || []).length === 0;
        if (metadata.isCover === true) {
            litter.images.forEach(image => { image.isCover = false; });
        }
        litter.images.push({
            url: imageUrl,
            r2Key: key,
            ...metadata,
            isCover: metadata.isCover === true || (metadata.isCover === undefined && isFirstImage),
        });
        await litter.save();

        res.json({ url: imageUrl, r2Key: key, images: litter.images });
    } catch (err) {
        console.error('Error uploading litter image:', err);
        res.status(500).json({ message: 'Failed to upload image' });
    }
});

// PUT /api/litters/:id_backend/images/:r2Key
// Update optional metadata for one litter gallery image.
router.put('/:id_backend/images/:r2Key', async (req, res) => {
    try {
        const litter = await Litter.findById(req.params.id_backend);
        if (!litter) return res.status(404).json({ message: 'Litter not found' });
        if (String(litter.creatorId) !== String(req.user.id) && !litter.linkedOwners.some(id => String(id) === String(req.user.id))) {
            return res.status(403).json({ message: 'Not your litter' });
        }

        const r2Key = decodeURIComponent(req.params.r2Key);
        const image = (litter.images || []).find(item => item.r2Key === r2Key);
        if (!image) return res.status(404).json({ message: 'Image not found' });

        const parsedMetadata = parseLitterImageMetadata(req.body, litter);
        if (parsedMetadata.error) return res.status(400).json({ message: parsedMetadata.error });
        const metadata = parsedMetadata.metadata;
        if (metadata.isCover === true) {
            litter.images.forEach(item => { item.isCover = false; });
        }
        Object.assign(image, metadata);
        await litter.save();
        res.json({ images: litter.images });
    } catch (err) {
        console.error('Error updating litter image metadata:', err);
        res.status(500).json({ message: 'Failed to update image details' });
    }
});

// DELETE /api/litters/:id_backend/images/:r2Key
// Remove one image from a litter by its R2 key (URL-encoded).
router.delete('/:id_backend/images/:r2Key', async (req, res) => {
    try {
        const litter = await Litter.findById(req.params.id_backend);
        if (!litter) return res.status(404).json({ message: 'Litter not found' });
        if (String(litter.creatorId) !== String(req.user.id) && !litter.linkedOwners.some(id => String(id) === String(req.user.id))) {
            return res.status(403).json({ message: 'Not your litter' });
        }

        const r2Key = decodeURIComponent(req.params.r2Key);
        const before = litter.images.length;
        litter.images = litter.images.filter(img => img.r2Key !== r2Key);
        if (litter.images.length === before) {
            return res.status(404).json({ message: 'Image not found' });
        }
        if (litter.images.length && !litter.images.some(img => img.isCover)) {
            litter.images[0].isCover = true;
        }
        await litter.save();
        res.json({ message: 'Image removed', images: litter.images });
    } catch (err) {
        console.error('Error deleting litter image:', err);
        res.status(500).json({ message: 'Failed to delete image' });
    }
});

module.exports = router;