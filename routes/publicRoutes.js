const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const { getPublicProfile, getPublicAnimalsByOwner } = require('../database/db_service');
const { PublicAnimal, Animal, Enclosure, Location, PublicProfile, User, GeneticsData, Litter, BreederRating, Notification } = require('../database/models');
const { calculateInbreedingCoefficient, calculateInbreedingCoefficientWithDiagnostics } = require('../utils/inbreeding');
const { formatPublicEnclosure, formatPublicEnclosureSummary } = require('../utils/publicEnclosure');

// --- Public Access Route Controllers (NO AUTH REQUIRED) ---

// GET /api/public/profile/:id_public
// 1. Gets a public profile for display.
router.get('/profile/:id_public', async (req, res) => {
    try {
        // Accept string IDs (CTU2) or legacy numeric IDs (2)
        const id_public = req.params.id_public;
        
        if (!id_public) {
            return res.status(400).json({ message: 'Invalid public ID format.' });
        }

        const profile = await getPublicProfile(id_public);

        // Success: Return the public profile data
        res.status(200).json(profile);
    } catch (error) {
        console.error('Error fetching public profile:', error);
        if (error.message.includes('not found')) {
            // User Public ID doesn't exist
            return res.status(404).json({ message: error.message });
        }
        res.status(500).json({ message: 'Internal server error while fetching public profile.' });
    }
});


// GET /api/public/news?limit=1 (defaults to the single most recent article)
// Public news for the logged-out landing page. Broadcasts are stored as one Notification per
// recipient, so identical title+message+timestamp copies are grouped into a single item.
// Only broadcasts that reached at least NEWS_MIN_RECIPIENTS users are shown, so a test broadcast
// sent to a handful of accounts is never exposed publicly. Warnings, alerts and polls are excluded.
const NEWS_MIN_RECIPIENTS = 5;
router.get('/news', async (req, res) => {
    try {
        const limit = Math.min(Math.max(parseInt(req.query.limit || '1', 10) || 1, 1), 20);
        const now = new Date();
        const items = await Notification.aggregate([
            {
                $match: {
                    type: { $in: ['broadcast', 'announcement'] },
                    broadcastType: { $nin: ['warning', 'alert', 'poll'] },
                    title: { $type: 'string', $ne: '' },
                    createdAt: { $lte: now },
                    $or: [{ isPending: { $ne: true } }, { sendAt: { $lte: now } }],
                },
            },
            {
                $group: {
                    _id: { title: '$title', message: '$message', createdAt: '$createdAt' },
                    recipients: { $sum: 1 },
                    id: { $first: '$_id' },
                },
            },
            { $match: { recipients: { $gte: NEWS_MIN_RECIPIENTS } } },
            { $sort: { '_id.createdAt': -1 } },
            { $limit: limit },
        ]);

        res.status(200).json(items.map(g => ({
            id: String(g.id),
            title: g._id.title,
            message: g._id.message || '',
            createdAt: g._id.createdAt,
        })));
    } catch (error) {
        console.error('Error fetching public news:', error);
        res.status(500).json({ message: 'Failed to fetch news.' });
    }
});

// GET /api/public/animals/newest?limit=12
// Newly published public animal profiles for the Community page. MUST stay above
// '/animals/:creatorId_public' or Express would treat "newest" as a creator ID.
router.get('/animals/newest', async (req, res) => {
    try {
        const limit = Math.min(Math.max(parseInt(req.query.limit || '12', 10) || 12, 1), 50);
        // Order by the highest CTC number (IDs come from an incrementing counter, so higher =
        // newer animal). numericOrdering makes CTC1001 rank above CTC999 instead of sorting
        // the strings alphabetically. Legacy/non-CTC IDs are excluded.
        const animals = await PublicAnimal.find({ isDisplay: true, id_public: /^CTC\d+$/ })
            .collation({ locale: 'en', numericOrdering: true })
            .sort({ id_public: -1 })
            .limit(limit)
            .select('id_public prefix name suffix species gender imageUrl photoUrl breederId_public manualBreederName creatorId_public createdAt')
            .lean();

        // Resolve breeder display names (only when the breeder opted to show them)
        const breederIds = [...new Set(animals.map(a => a.breederId_public).filter(Boolean))];
        const profiles = breederIds.length
            ? await PublicProfile.find({ id_public: { $in: breederIds } })
                .select('id_public breederName showBreederName personalName showPersonalName')
                .lean()
            : [];
        const profileMap = {};
        for (const p of profiles) profileMap[p.id_public] = p;

        const result = animals.map(a => {
            const p = profileMap[a.breederId_public];
            let breederName = a.manualBreederName || null;
            if (p) {
                if (p.showBreederName && p.breederName) breederName = p.breederName;
                else if (p.showPersonalName && p.personalName) breederName = p.personalName;
            }
            return { ...a, breederName };
        });

        res.status(200).json(result);
    } catch (error) {
        console.error('Error fetching newest public animals:', error);
        res.status(500).json({ message: 'Failed to fetch newest animals.' });
    }
});

// GET /api/public/animals?ids[]=CTC1&ids[]=CTC2  (also accepts ?ids=CTC1,CTC2)
// Batch lookup of public animal profiles by id_public. Capped at 200 IDs per request;
// the client should chunk larger lists.
const PUBLIC_ANIMALS_BATCH_MAX = 200;
router.get('/animals', async (req, res) => {
    try {
        let ids = req.query.ids;
        if (typeof ids === 'string') ids = ids.split(',');
        if (!Array.isArray(ids)) return res.status(200).json([]);
        ids = [...new Set(ids.map(id => String(id).trim()).filter(Boolean))];
        if (ids.length > PUBLIC_ANIMALS_BATCH_MAX) {
            return res.status(400).json({ message: `Too many ids (max ${PUBLIC_ANIMALS_BATCH_MAX} per request).` });
        }
        if (ids.length === 0) return res.status(200).json([]);

        const animals = await PublicAnimal.find({ id_public: { $in: ids }, isDisplay: true }).lean();
        res.status(200).json(animals);
    } catch (error) {
        console.error('Error fetching public animals by ids:', error);
        res.status(500).json({ message: 'Failed to fetch public animals.' });
    }
});

// GET /api/public/animals/public-all - Fetch ALL animals without authentication (paginated)
// IMPORTANT: This MUST come BEFORE /animals/:creatorId_public to avoid being caught by the dynamic route
// This endpoint is specifically for breeding galleries (breeding males, breeding females,
// offspring, and litters) that need to display data publicly without requiring user login.
// Returns animals in paginated sets; use ?page=N&limit=M to page through results.
// Default limit is 500 per page (sets of 500). Max recommended 500 to avoid timeouts.
router.get('/animals/public-all', async (req, res) => {
    try {
        console.log('[PUBLIC-ALL] Fetching all animals from database...');
        
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(500, Math.max(1, parseInt(req.query.limit) || 500));
        const skip = (page - 1) * limit;
        
        // Use Mongoose Animal model (not PublicAnimal) to get ALL animals with ALL fields
        // This is needed because breeding galleries filter client-side by creatorId_public, status, etc.
        const [animals, total] = await Promise.all([
            Animal.find({})
                .skip(skip)
                .limit(limit)
                .select('-__v')  // Exclude only the MongoDB version key
                .lean(),         // Return plain JavaScript objects for better performance
            Animal.countDocuments({})
        ]);
        
        console.log(`[PUBLIC-ALL] Page ${page}: fetched ${animals.length} animals (total: ${total})`);
        
        // Add cache headers for better performance (5 minutes cache)
        // This reduces database load for frequently accessed public pages
        res.set('Cache-Control', 'public, max-age=300'); // 5 minutes
        
        // Return in the standard { data: [...] } format that the frontend expects
        // also include pagination metadata: page, limit, total, hasMore
        res.status(200).json({
            data: animals,
            page,
            limit,
            total,
            hasMore: (skip + animals.length) < total
        });
    } catch (error) {
        console.error('[PUBLIC-ALL] Error fetching animals:', error);
        res.status(500).json({ 
            error: 'Failed to fetch animals',
            message: error.message 
        });
    }
});

// GET /api/public/litters/public-all - Fetch ALL litters without authentication (paginated)
// IMPORTANT: This MUST come BEFORE /litters/:creatorId_public (if such route exists)
// This endpoint is specifically for breeding galleries that need to display litter data publicly
// without requiring user login. Returns litters in paginated sets; use ?page=N&limit=M.
// Default limit is 500 per page (sets of 500). Max recommended 500 to avoid timeouts.
router.get('/litters/public-all', async (req, res) => {
    try {
        console.log('[PUBLIC-LITTERS-ALL] Fetching all litters from database...');
        
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(500, Math.max(1, parseInt(req.query.limit) || 500));
        const skip = (page - 1) * limit;
        
        // Use Mongoose Litter model to get ALL litters with ALL fields
        // This is needed because breeding galleries filter client-side by sireId_public, damId_public, etc.
        const [litters, total] = await Promise.all([
            Litter.find({})
                .skip(skip)
                .limit(limit)
                .select('-__v')  // Exclude only the MongoDB version key
                .lean(),         // Return plain JavaScript objects for better performance
            Litter.countDocuments({})
        ]);
        
        console.log(`[PUBLIC-LITTERS-ALL] Page ${page}: fetched ${litters.length} litters (total: ${total})`);
        
        // Add cache headers for better performance (5 minutes cache)
        // This reduces database load for frequently accessed public pages
        res.set('Cache-Control', 'public, max-age=300'); // 5 minutes
        
        // Return in the standard { data: [...] } format that the frontend expects
        // also include pagination metadata: page, limit, total, hasMore
        res.status(200).json({
            data: litters,
            page,
            limit,
            total,
            hasMore: (skip + litters.length) < total
        });
    } catch (error) {
        console.error('[PUBLIC-LITTERS-ALL] Error fetching litters:', error);
        res.status(500).json({ 
            error: 'Failed to fetch litters',
            message: error.message 
        });
    }
});

// GET /api/public/litters/:creatorId_public
// Returns ALL litters created by a given public creator ID (e.g., "CTU2"),
// without authentication. Filters by creatorId ObjectId resolved via PublicProfile.
// Accepts string public IDs (CTU2) like /animals/:creatorId_public does.
router.get('/litters/:creatorId_public', async (req, res) => {
    try {
        const creatorId_public = req.params.creatorId_public;

        if (!creatorId_public) {
            return res.status(400).json({ message: 'Invalid public creator ID format.' });
        }

        const profile = await PublicProfile.findOne({ id_public: creatorId_public }).select('userId_backend').lean();
        if (!profile) {
            return res.status(404).json({ message: 'Creator not found.' });
        }

        const litters = await Litter.find({ creatorId: profile.userId_backend })
            .select('-__v')
            .sort({ birthDate: -1 })
            .lean();

        res.set('Cache-Control', 'public, max-age=300');
        res.status(200).json(litters);
    } catch (error) {
        console.error('[PUBLIC-LITTERS-BY-CREATOR] Error fetching litters:', error);
        res.status(500).json({ error: 'Failed to fetch litters', message: error.message });
    }
});

// GET /api/public/animals/:creatorId_public
// 2. Gets all publicly visible animals belonging to a specific owner.
router.get('/animals/:creatorId_public', async (req, res) => {
    try {
        // Accept string IDs (CTU2) or legacy numeric IDs (2)
        const creatorId_public = req.params.creatorId_public;

        if (!creatorId_public) {
            return res.status(400).json({ message: 'Invalid public owner ID format.' });
        }

        const animals = await getPublicAnimalsByOwner(creatorId_public);

        // Success: Returns 200 with an array of public animals (can be empty if none are shared).
        res.status(200).json(animals);
    } catch (error) {
        console.error('Error fetching public animals:', error);
        res.status(500).json({ message: 'Internal server error while fetching public animals.' });
    }
});


// Serve uploaded files at GET /api/uploads/:filename
// Note: this router is expected to be mounted at '/api' in the main server,
// so this will respond to '/api/uploads/<filename>'.
router.get('/uploads/:filename', (req, res) => {
    try {
        const uploadsDir = path.join(__dirname, '..', 'uploads');
        const filename = path.basename(req.params.filename);
        const filePath = path.join(uploadsDir, filename);
        if (!fs.existsSync(filePath)) return res.status(404).send('Not found');
        return res.sendFile(filePath);
    } catch (err) {
        console.error('Error serving upload file:', err);
        return res.status(500).send('Server error');
    }
});

// --- Global/Public search for users/breeders (public endpoint) ---
// Support query: /api/public/profiles/search?query=...&limit=50
router.get('/profiles/search', async (req, res) => {
    try {
        const { query, limit } = req.query;
        const searchLimit = Math.min(parseInt(limit || '50', 10) || 50, 500);
        
        let filter = {};
        if (query && query.trim()) {
            const searchTerm = query.trim();
            // Search by breederName, personalName, or id_public.
            // id_public is always stored uppercase with no separators (e.g. "CTU1001"), but users
            // may type it many ways: "ctu1001", "CTU 1001", "CTU-1001", "CT1001", or just "1001".
            // Strip any optional CT/CTU prefix and separators, keep the trailing digits, and match
            // the rebuilt "CTU<digits>" case-insensitively (regex, not exact-match) so partial/odd
            // casing/formatting still finds the profile.
            const digitsMatch = searchTerm.match(/^(?:CTU?[- ]?)?(\d+)$/i);

            const orClauses = [
                { breederName: { $regex: searchTerm, $options: 'i' } },
                { personalName: { $regex: searchTerm, $options: 'i' } }
            ];

            if (digitsMatch) {
                // Pure/near-ID search term (digits, optionally prefixed) match id_public exactly
                // (case-insensitive) once rebuilt as CTU<digits>, e.g. "1001" or "ctu 1001" -> CTU1001.
                const rebuiltId = `CTU${digitsMatch[1]}`;
                orClauses.unshift({ id_public: { $regex: `^${rebuiltId}$`, $options: 'i' } });
            } else {
                // Otherwise still allow partial/case-insensitive id_public matches, e.g. typing
                // just part of the ID or mixed case.
                orClauses.unshift({ id_public: { $regex: searchTerm, $options: 'i' } });
            }

            filter.$or = orClauses;
        }
        
        const profiles = await PublicProfile.find(filter)
            .limit(searchLimit)
            .lean();
        
        console.log('[PROFILE SEARCH] Query:', query, 'Found profiles:', profiles.length);
        if (profiles.length > 0) {
            console.log('[PROFILE SEARCH] First profile:', {
                id_public: profiles[0].id_public,
                personalName: profiles[0].personalName,
                breederName: profiles[0].breederName,
                showBreederName: profiles[0].showBreederName,
                profileImage: profiles[0].profileImage ? 'present' : 'none'
            });
        }
        
        res.status(200).json(profiles);
    } catch (error) {
        console.error('Error searching public profiles:', error);
        res.status(500).json({ message: 'Internal server error while searching profiles.' });
    }
});

// GET /api/public/users/newest - Get newest registered users
router.get('/users/newest', async (req, res) => {
    try {
        const limit = Math.min(parseInt(req.query.limit || '10', 10), 50);
        
        const newestUsers = await PublicProfile.find({})
            .sort({ createdAt: -1 })
            .limit(limit)
            .select('id_public personalName breederName showPersonalName showBreederName profileImage createdAt accountStatus monthlyDonationActive lastDonationDate')
            .lean();
        
        // Filter out banned users
        const activeUsers = newestUsers.filter(u => u.accountStatus !== 'banned');
        
        res.status(200).json(activeUsers);
    } catch (error) {
        console.error('Error fetching newest users:', error);
        res.status(500).json({ message: 'Internal server error while fetching newest users.' });
    }
});

// GET /api/public/users/active - Get users who were active recently (via lastActive heartbeat)
router.get('/users/active', async (req, res) => {
    try {
        const minutes = Math.min(parseInt(req.query.minutes || '30', 10), 4320); // Default 30 min, max 3 days
        const timeThreshold = new Date(Date.now() - minutes * 60 * 1000);

        // Use lastActive (real-time activity) with fallback to last_login for users without lastActive yet
        const recentlyActive = await User.find({
            $or: [
                { lastActive: { $gte: timeThreshold } },
                { lastActive: null, last_login: { $gte: timeThreshold } }
            ],
            accountStatus: { $ne: 'banned' },
            id_public: { $ne: 'CTU8' }
        })
        .select('id_public lastActive last_login')
        .lean();

        const userIds = recentlyActive.map(u => u.id_public).filter(Boolean);
        // Build a map of lastActive per user
        const activeMap = {};
        recentlyActive.forEach(u => { if (u.id_public) activeMap[u.id_public] = u.lastActive || u.last_login; });

        const activeUsers = await PublicProfile.find({
            id_public: { $in: userIds },
            accountStatus: { $ne: 'banned' }
        })
        .select('id_public personalName breederName showPersonalName showBreederName profileImage createdAt accountStatus monthlyDonationActive lastDonationDate')
        .lean();

        // Attach lastActive timestamp for frontend sorting and attach to each profile
        const withTimestamp = activeUsers.map(u => ({ ...u, lastActive: activeMap[u.id_public] || null }));
        // Sort most-recently-active first
        withTimestamp.sort((a, b) => new Date(b.lastActive) - new Date(a.lastActive));

        res.status(200).json(withTimestamp);
    } catch (error) {
        console.error('Error fetching active users:', error);
        res.status(500).json({ message: 'Internal server error while fetching active users.' });
    }
});

// GET /api/public/users/count - Get total count of registered and verified users
router.get('/users/count', async (req, res) => {
    try {
        const totalUsers = await User.countDocuments({ emailVerified: true });
        res.status(200).json({ totalUsers });
    } catch (error) {
        console.error('Error fetching user count:', error);
        res.status(500).json({ message: 'Internal server error while fetching user count.' });
    }
});

// GET /api/public/community-stats - Site-wide totals used for fun facts / marketing copy
router.get('/community-stats', async (req, res) => {
    try {
        const [totalUsers, totalAnimals, countries] = await Promise.all([
            User.countDocuments({ emailVerified: true }),
            Animal.countDocuments({}),
            User.distinct('country', { country: { $ne: null } })
        ]);
        res.status(200).json({ totalUsers, totalAnimals, totalCountries: countries.length });
    } catch (error) {
        console.error('Error fetching community stats:', error);
        res.status(500).json({ message: 'Internal server error while fetching community stats.' });
    }
});

// TEMPORARY MIGRATION ENDPOINT - Remove after running once
router.get('/migrate-profiles-temp', async (req, res) => {
    try {
        const { User, PublicProfile } = require('../database/models');
        const publicProfiles = await PublicProfile.find({});
        let updated = 0;
        const results = [];

        for (const profile of publicProfiles) {
            const user = await User.findById(profile.userId_backend);
            if (user) {
                await PublicProfile.updateOne(
                    { _id: profile._id },
                    {
                        personalName: user.personalName,
                        showBreederName: user.showBreederName || false,
                        breederName: user.breederName || null
                    }
                );
                results.push({ id: profile.id_public, personalName: user.personalName, breederName: user.breederName });
                updated++;
            }
        }
        res.json({ updated, results });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Debug endpoint to check PublicAnimal count
router.get('/public-animals-count', async (req, res) => {
    try {
        const count = await PublicAnimal.countDocuments();
        const sample = await PublicAnimal.find().limit(3).lean();
        return res.status(200).json({ count, sample });
    } catch (error) {
        console.error('Error counting public animals:', error);
        return res.status(500).json({ message: 'Error counting public animals' });
    }
});

// Version check endpoint for debugging Railway deployments
router.get('/version-check', (req, res) => {
    res.json({ 
        version: 'v2-with-new-public-all-endpoint',
        timestamp: new Date().toISOString(),
        endpoint: 'Fixed /animals/public-all with { data: [...] } format'
    });
});

// --- Get single public animal by id_public ---
// GET /api/public/animal/:id_public
router.get('/animal/:id_public', async (req, res) => {
    try {
        // Accept string IDs (CTC1001) or legacy numeric IDs (1001)
        const id_public = req.params.id_public;
        
        if (!id_public) {
            return res.status(400).json({ message: 'Invalid animal ID format.' });
        }

        const animal = await PublicAnimal.findOne({ id_public }).lean();
        
        if (!animal) {
            return res.status(404).json({ message: 'Public animal not found.' });
        }

        // Older mirrors predate syncing of identification numbers - backfill from the source record.
        const idKeys = ['breederAssignedId', 'microchipNumber', 'pedigreeRegistrationId', 'tattooId', 'ringId', 'eartagNumber', 'colonyId', 'identifiers'];
        const source = await Animal.findOne({ id_public }).select(idKeys.join(' ')).lean();
        if (source) {
            idKeys.forEach((key) => { if (!animal[key] && source[key]) animal[key] = source[key]; });
        }

        return res.status(200).json(animal);
    } catch (error) {
        console.error('Error fetching public animal:', error);
        return res.status(500).json({ message: 'Internal server error while fetching public animal.' });
    }
});

// GET /api/public/animal/:id_public/enclosure
// Enclosure details and tasks are only shared when the enclosure owner explicitly enables it.
router.get('/animal/:id_public/enclosure', async (req, res) => {
    try {
        const publicAnimal = await PublicAnimal.findOne({ id_public: req.params.id_public }).select('_id enclosureId').lean();
        if (!publicAnimal) return res.status(404).json({ message: 'Public animal not found.' });

        const animal = await Animal.findOne({ id_public: req.params.id_public, isDisplay: true })
            .select('enclosureId')
            .lean();
        const enclosureId = animal?.enclosureId || publicAnimal.enclosureId;
        if (!enclosureId) return res.status(404).json({ message: 'No enclosure is assigned to this animal.' });

        const enclosure = await Enclosure.findById(enclosureId)
            .select('creatorId name enclosureType showDetailsOnPublicProfile purpose purposeDescription buildingId roomId dimensions capacity tempMin tempMax temperatureUnit humidityMin humidityMax lightsOnTime lightsOffTime lightTimeFormat lightingType bedding enrichment notes tags speciesLabels imageUrl cleaningTasks')
            .lean();
        if (!enclosure) return res.status(404).json({ message: 'Assigned enclosure not found.' });
        if (!enclosure.showDetailsOnPublicProfile) {
            return res.status(200).json(formatPublicEnclosureSummary(enclosure));
        }

        const locationIds = [enclosure.buildingId, enclosure.roomId].filter(Boolean);
        const locations = locationIds.length
            ? await Location.find({ _id: { $in: locationIds }, creatorId: enclosure.creatorId }).select('name type').lean()
            : [];
        return res.status(200).json(formatPublicEnclosure(enclosure, locations));
    } catch (error) {
        console.error('Error fetching public enclosure details:', error);
        return res.status(500).json({ message: 'Internal server error while fetching public enclosure details.' });
    }
});

// --- Global/Public search for animals (public endpoint) ---
// Support query: /api/global/animals?display=true&name=...&id_public=...&gender=...&birthdateBefore=YYYY-MM-DD
router.get('/global/animals', async (req, res) => {
    try {
        const Model = (typeof PublicAnimal !== 'undefined' && PublicAnimal) ? PublicAnimal : Animal;
        const q = {};
        const query = req.query || {};

        console.log('Global animals search - Model:', Model.modelName, 'Query params:', query);

        // Note: PublicAnimal collection only contains public animals by design (syncAnimalToPublic
        // only adds animals with isDisplay === true), so no extra filter needed here.

        if (query.name) {
            // Search name, prefix, suffix, and id_public (OR) so prefix/suffix names like "FKM" are findable
            const nameRegex = { $regex: query.name, $options: 'i' };
            q.$or = [{ name: nameRegex }, { prefix: nameRegex }, { suffix: nameRegex }, { id_public: nameRegex }];
        }

        if (query.id_public) {
            // Handle both string (CTC1001) and legacy numeric IDs
            q.id_public = query.id_public;
        }

        if (query.gender) {
            q.gender = query.gender;
        }

        if (query.birthdateBefore) {
            const dt = new Date(query.birthdateBefore);
            if (!isNaN(dt.getTime())) {
                // Show animals born before/on date, plus those with unknown DOB
                q.$or = [
                    { birthDate: { $lte: dt.toISOString().split('T')[0] } },
                    { birthDate: null },
                    { birthDate: { $exists: false } }
                ];
            }
        }

        // Filter by status if provided
        if (query.status) {
            q.status = query.status;
        }

        // Cap results at 1000 to prevent OOM crashes; default to 1000 when no limit specified
        const limit = query.limit ? Math.min(parseInt(query.limit, 10) || 1000, 1000) : 1000;

        console.log('Global animals search - Query filter:', q, 'Limit:', limit);
        const docs = await Model.find(q).limit(limit).lean();
        console.log('Global animals search - Results count:', docs.length);

        // For each doc, backfill sireId_public/damId_public from the private Animal record
        // in case the PublicAnimal record is stale (parents linked after the last sync).
        const ids = docs.map(d => d.id_public).filter(Boolean);
        const privateParents = ids.length
            ? await Animal.find({ id_public: { $in: ids } }).select('id_public sireId_public damId_public breederAssignedId microchipNumber pedigreeRegistrationId tattooId ringId eartagNumber colonyId identifiers').lean()
            : [];
        // Identification numbers missing on older PublicAnimal mirrors are backfilled from the source record.
        const ID_KEYS = ['breederAssignedId', 'microchipNumber', 'pedigreeRegistrationId', 'tattooId', 'ringId', 'eartagNumber', 'colonyId', 'identifiers'];
        const privateParentMap = {};
        for (const p of privateParents) privateParentMap[p.id_public] = p;

        // All docs in the PublicAnimal collection are public by definition ensure isDisplay
        // is explicitly true in the response even if a stale doc were ever missing it.
        const publicDocs = docs.map(doc => {
            const priv = privateParentMap[doc.id_public];
            const idBackfill = {};
            ID_KEYS.forEach((key) => { if (!doc[key] && priv?.[key]) idBackfill[key] = priv[key]; });
            return {
                ...doc,
                ...idBackfill,
                sireId_public: doc.sireId_public || priv?.sireId_public || null,
                damId_public: doc.damId_public || priv?.damId_public || null,
                isDisplay: true,
            };
        });
        return res.status(200).json(publicDocs);
    } catch (error) {
        console.error('Error fetching global animals:', error && (error.stack || error));
        return res.status(500).json({ message: 'Internal server error while fetching global animals.' });
    }
});

// --- Get offspring for a specific animal (public endpoint) ---
// GET /api/public/animal/:id_public/offspring
// Works for both authenticated and unauthenticated users
// Authenticated: returns ALL offspring (private + public)
// Unauthenticated: returns only PUBLIC offspring
router.get('/animal/:id_public/offspring', async (req, res) => {
    try {
        const { id_public } = req.params;
        const animalIdPublic = parseInt(id_public, 10);

        if (isNaN(animalIdPublic)) {
            return res.status(400).json({ message: 'Invalid animal ID.' });
        }

        const { Litter, Animal } = require('../database/models');
        
        // Check if request has authentication (optional)
        // Note: This route is public, so req.user may or may not exist
        const authHeader = req.headers.authorization;
        let authenticatedUserId = null;
        
        if (authHeader && authHeader.startsWith('Bearer ')) {
            try {
                const jwt = require('jsonwebtoken');
                const token = authHeader.substring(7);
                const decoded = jwt.verify(token, process.env.JWT_SECRET || 'your-secret-key');
                authenticatedUserId = decoded.id;
            } catch (err) {
                // Invalid token, treat as unauthenticated
                console.log('Invalid token in public offspring endpoint, treating as unauthenticated');
            }
        }

        const isAuthenticated = !!authenticatedUserId;

        // Find all offspring where this animal is either sire or dam
        let allOffspring = [];

        // ALWAYS get public offspring first
        const publicOffspring = await PublicAnimal.find({
            $or: [
                { sireId_public: animalIdPublic },
                { damId_public: animalIdPublic }
            ]
        }).lean();

        // Use a map to deduplicate by id_public
        const offspringMap = new Map();
        
        publicOffspring.forEach(animal => {
            offspringMap.set(animal.id_public, animal);
        });

        if (isAuthenticated) {
            // For authenticated users: ALSO include their own private offspring
            // Only add private offspring that the authenticated user owns
            const privateOffspring = await Animal.find({
                $or: [
                    { sireId_public: animalIdPublic },
                    { damId_public: animalIdPublic }
                ],
                creatorId: authenticatedUserId
            }).lean();
            
            // Add private offspring (won't duplicate if already in public collection)
            privateOffspring.forEach(animal => {
                if (!offspringMap.has(animal.id_public)) {
                    offspringMap.set(animal.id_public, animal);
                }
            });
        }

        allOffspring = Array.from(offspringMap.values());

        // Group offspring by litter (based on birthDate and other parent)
        const litterGroups = new Map();

        for (const offspring of allOffspring) {
            // Determine the other parent ID
            const isSire = offspring.sireId_public === animalIdPublic;
            const otherParentId = isSire 
                ? offspring.damId_public
                : offspring.sireId_public;
            const otherParentType = isSire ? 'dam' : 'sire';

            // Create a unique key for the litter based on birthDate and other parent
            const birthDate = offspring.birthDate ? new Date(offspring.birthDate).toISOString().split('T')[0] : 'unknown';
            const litterKey = `${birthDate}_${otherParentId || 'none'}`;

            if (!litterGroups.has(litterKey)) {
                litterGroups.set(litterKey, {
                    birthDate: offspring.birthDate,
                    otherParentId: otherParentId,
                    otherParentType: otherParentType,
                    offspring: []
                });
            }

            litterGroups.get(litterKey).offspring.push(offspring);
        }

        // Convert to array and fetch additional data for each litter
        const littersWithOffspring = await Promise.all(
            Array.from(litterGroups.values()).map(async (group) => {
                // Try to find a matching litter record
                let litterRecord = null;
                if (group.birthDate && group.otherParentId) {
                    litterRecord = await Litter.findOne({
                        birthDate: group.birthDate,
                        $or: [
                            { sireId_public: animalIdPublic, damId_public: group.otherParentId },
                            { sireId_public: group.otherParentId, damId_public: animalIdPublic }
                        ]
                    }).lean();
                }

                // Fetch other parent data
                let otherParent = null;
                if (group.otherParentId) {
                    if (isAuthenticated) {
                        // For authenticated users: try private Animal first (their own animals)
                        otherParent = await Animal.findOne({ 
                            id_public: group.otherParentId,
                            creatorId: authenticatedUserId 
                        }).lean();
                        
                        // If not found in own animals, try PublicAnimal
                        if (!otherParent) {
                            otherParent = await PublicAnimal.findOne({ id_public: group.otherParentId }).lean();
                        }

                        // If still not found, check Animal collection (for hidden/private animals)
                        // Only return basic display info, no sensitive data
                        if (!otherParent) {
                            const privateParent = await Animal.findOne({ id_public: group.otherParentId })
                                .select('id_public name prefix suffix gender imageUrl photoUrl species')
                                .lean();
                            if (privateParent) {
                                otherParent = {
                                    ...privateParent,
                                    isHidden: true // Flag to indicate this parent is not publicly accessible
                                };
                            }
                        }
                    } else {
                        // For unauthenticated users: ONLY show public parents
                        otherParent = await PublicAnimal.findOne({ id_public: group.otherParentId }).lean();
                        // If not found in PublicAnimal, leave as null (will show as "Unknown")
                    }
                }

                return {
                    litterId: litterRecord?._id || null,
                    litterName: litterRecord?.breedingPairCodeName || null,
                    birthDate: group.birthDate,
                    sireId_public: group.otherParentType === 'dam' ? animalIdPublic : group.otherParentId,
                    damId_public: group.otherParentType === 'sire' ? animalIdPublic : group.otherParentId,
                    otherParent: otherParent,
                    otherParentType: group.otherParentType,
                    offspring: group.offspring,
                    numberBorn: group.offspring.length
                };
            })
        );

        // Sort by birth date (most recent first)
        littersWithOffspring.sort((a, b) => {
            if (!a.birthDate) return 1;
            if (!b.birthDate) return -1;
            return new Date(b.birthDate) - new Date(a.birthDate);
        });

        // Filter out litters with no offspring (can happen when all offspring are private in public view)
        const filteredLitters = littersWithOffspring.filter(litter => litter.offspring && litter.offspring.length > 0);

        res.status(200).json(filteredLitters);
    } catch (error) {
        console.error('Error fetching offspring:', error);
        res.status(500).json({ message: 'Internal server error while fetching offspring.' });
    }
});

// --- Marketplace: Animals for sale or stud (public endpoint) ---
// GET /api/public/marketplace
// Query params: type (sale|stud|all), species, gender, country, state, minPrice, maxPrice, currency, search, page, limit
router.get('/marketplace', async (req, res) => {
    try {
        const query = req.query || {};
        const type = query.type || 'all'; // 'sale', 'stud', or 'all'
        const page = Math.max(1, parseInt(query.page, 10) || 1);
        const limit = Math.min(50, Math.max(1, parseInt(query.limit, 10) || 20));
        const skip = (page - 1) * limit;

        // Build the base filter - only public animals that are for sale or available for breeding
        const filter = {
            isDisplay: true // Must have public profile enabled
        };
        
        if (type === 'sale') {
            filter.isForSale = true;
        } else if (type === 'stud') {
            filter.availableForBreeding = true;
        } else {
            // 'all' - either for sale OR available for breeding
            filter.$or = [
                { isForSale: true },
                { availableForBreeding: true }
            ];
        }

        // Species filter
        if (query.species) {
            filter.species = { $regex: query.species, $options: 'i' };
        }

        // Gender filter
        if (query.gender) {
            filter.gender = query.gender;
        }

        // Country filter - filter by owner's country
        let countryFilteredcreatorIds = null;
        if (query.country) {
            const countryQuery = { country: query.country };
            // If filtering US and a state is provided, also filter by state
            if (query.country === 'US' && query.state) {
                countryQuery.state = query.state;
            }
            const usersInCountry = await User.find(countryQuery)
                .select('id_public')
                .lean();
            countryFilteredcreatorIds = usersInCountry.map(u => u.id_public);
            
            // If no users found in that country, return empty results
            if (countryFilteredcreatorIds.length === 0) {
                return res.status(200).json({
                    animals: [],
                    pagination: {
                        page,
                        limit,
                        total: 0,
                        totalPages: 0
                    }
                });
            }
            
            filter.creatorId_public = { $in: countryFilteredcreatorIds };
        }

        // Search by name or ID
        if (query.search) {
            const searchFilter = [
                { name: { $regex: query.search, $options: 'i' } },
                { id_public: { $regex: query.search, $options: 'i' } }
            ];
            if (filter.$or) {
                // Already have $or, need to use $and
                filter.$and = [
                    { $or: filter.$or },
                    { $or: searchFilter }
                ];
                delete filter.$or;
            } else {
                filter.$or = searchFilter;
            }
        }

        // Price range filters (for sale animals)
        if (query.minPrice || query.maxPrice) {
            const priceFilter = {};
            if (query.minPrice) priceFilter.$gte = parseFloat(query.minPrice);
            if (query.maxPrice) priceFilter.$lte = parseFloat(query.maxPrice);
            
            // Only apply to sale price if filtering for sale, or both if filtering all
            if (type === 'sale') {
                filter.salePriceAmount = priceFilter;
            } else if (type === 'stud') {
                filter.studFeeAmount = priceFilter;
            }
            // For 'all', skip price filter as it's complex to combine
        }

        // Currency filter
        if (query.currency) {
            if (type === 'sale') {
                filter.salePriceCurrency = query.currency;
            } else if (type === 'stud') {
                filter.studFeeCurrency = query.currency;
            }
        }

        // Use Animal collection to search across ALL users' animals
        const Model = Animal;

        // Get total count for pagination
        const total = await Model.countDocuments(filter);

        // Get animals with owner info
        const animals = await Model.find(filter)
            .sort({ updatedAt: -1 }) // Most recently updated first
            .skip(skip)
            .limit(limit)
            .lean();

        // Fetch owner info for each animal - use creatorId_public to look up owners
        const ownerPublicIds = [...new Set(animals.map(a => a.creatorId_public).filter(Boolean))];
        const owners = await User.find({ id_public: { $in: ownerPublicIds } })
            .select('id_public personalName breederName showBreederName country state profileImage')
            .lean();
        
        const ownerMap = {};
        owners.forEach(o => {
            ownerMap[o.id_public] = {
                id_public: o.id_public,
                displayName: o.showBreederName && o.breederName ? o.breederName : o.personalName,
                country: o.country || null,
                state: o.state || null,
                profileImage: o.profileImage || null
            };
        });

        // Enrich animals with owner display info
        const enrichedAnimals = animals.map(animal => ({
            ...animal,
            ownerInfo: animal.creatorId_public ? ownerMap[animal.creatorId_public] : null,
            listingType: animal.isForSale && animal.availableForBreeding ? 'both' 
                        : animal.isForSale ? 'sale' 
                        : 'stud'
        }));

        res.status(200).json({
            animals: enrichedAnimals,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit)
            }
        });
    } catch (error) {
        console.error('Error fetching marketplace animals:', error);
        res.status(500).json({ message: 'Internal server error while fetching marketplace.' });
    }
});

// --- Get available species for marketplace filter (public endpoint) ---
router.get('/marketplace/species', async (req, res) => {
    try {
        const Model = (typeof PublicAnimal !== 'undefined' && PublicAnimal) ? PublicAnimal : Animal;
        
        // Get distinct species from animals that are for sale or available for breeding
        const species = await Model.distinct('species', {
            $or: [
                { isForSale: true },
                { availableForBreeding: true }
            ]
        });

        // Filter out null/empty and sort alphabetically
        const filtered = species.filter(s => s && s.trim()).sort();
        
        res.status(200).json(filtered);
    } catch (error) {
        console.error('Error fetching marketplace species:', error);
        res.status(500).json({ message: 'Internal server error.' });
    }
});

// --- Get available countries for marketplace filter (public endpoint) ---
router.get('/marketplace/countries', async (req, res) => {
    try {
        // Get distinct countries from users who have animals for sale or available for breeding
        // First, get animals that are for sale or breeding
        const Model = (typeof PublicAnimal !== 'undefined' && PublicAnimal) ? PublicAnimal : Animal;
        const animals = await Model.find({
            $or: [
                { isForSale: true },
                { availableForBreeding: true }
            ]
        }).select('creatorId_public').lean();

        // Get unique owner IDs
        const creatorIds = [...new Set(animals.map(a => a.creatorId_public).filter(Boolean))];

        // Fetch countries from users
        const users = await User.find({ 
            id_public: { $in: creatorIds },
            country: { $exists: true, $ne: null, $ne: '' }
        }).select('country').lean();

        // Get distinct countries
        const countries = [...new Set(users.map(u => u.country).filter(Boolean))];

        // Map country codes to names and flags
        const countryNames = {
            'US': 'United States', 'CA': 'Canada', 'GB': 'United Kingdom', 'AU': 'Australia',
            'NZ': 'New Zealand', 'DE': 'Germany', 'FR': 'France', 'IT': 'Italy', 'HU': 'Hungary',
            'ES': 'Spain', 'NL': 'Netherlands', 'SE': 'Sweden', 'NO': 'Norway',
            'DK': 'Denmark', 'CH': 'Switzerland', 'BE': 'Belgium', 'AT': 'Austria',
            'PL': 'Poland', 'CZ': 'Czech Republic', 'IE': 'Ireland', 'PT': 'Portugal',
            'GR': 'Greece', 'RU': 'Russia', 'JP': 'Japan', 'KR': 'South Korea',
            'CN': 'China', 'IN': 'India', 'BR': 'Brazil', 'MX': 'Mexico',
            'ZA': 'South Africa', 'SG': 'Singapore', 'HK': 'Hong Kong', 'MY': 'Malaysia', 'TH': 'Thailand'
        };

        const countryList = countries.map(code => ({
            code,
            name: countryNames[code] || code,
            flag: getFlagEmoji(code)
        })).sort((a, b) => a.name.localeCompare(b.name));

        res.status(200).json(countryList);
    } catch (error) {
        console.error('Error fetching marketplace countries:', error);
        res.status(500).json({ message: 'Internal server error.' });
    }
});

// Helper function to convert country code to flag emoji
function getFlagEmoji(countryCode) {
    if (!countryCode || countryCode.length !== 2) return '🌍';
    const codePoints = countryCode
        .toUpperCase()
        .split('')
        .map(char => 127397 + char.charCodeAt());
    return String.fromCodePoint(...codePoints);
}

// ============================================
// GENETICS CALCULATOR PUBLIC ROUTES
// ============================================

// GET /api/public/genetics/available - Get list of species with published genetics
router.get('/genetics/available', async (req, res) => {
    try {
        // Find all published genetics data
        const publishedGenetics = await GeneticsData.find({ 
            isPublished: true 
        }).select('speciesName').sort({ speciesName: 1 });

        // Extract unique species names
        const speciesNames = [...new Set(publishedGenetics.map(g => g.speciesName))];

        res.status(200).json(speciesNames);
    } catch (error) {
        console.error('Error fetching available genetics species:', error);
        res.status(500).json({ message: 'Internal server error.' });
    }
});

// GET /api/public/genetics/:speciesName - Get published genetics data for a species
router.get('/genetics/:speciesName', async (req, res) => {
    try {
        const { speciesName } = req.params;

        if (!speciesName) {
            return res.status(400).json({ message: 'Species name is required.' });
        }

        // Find the most recent published genetics data for this species
        const geneticsData = await GeneticsData.findOne({
            speciesName: speciesName,
            isPublished: true
        }).sort({ version: -1, updatedAt: -1 });

        if (!geneticsData) {
            return res.status(404).json({ message: `No published genetics data found for species: ${speciesName}` });
        }

        // Transform the database format to the calculator format
        const geneLoci = {};

        // Some genes have a DB symbol that differs from their allele notation symbol.
        // These overrides ensure the geneLoci key matches the notation used in combinations.
        const geneSymbolOverrides = { 'Dw': 'Du', 'Cu': 'Ve', 'Wv': 'Wa', 'K': 'Ki' };
        const resolveKey = (symbol) => geneSymbolOverrides[symbol] || symbol;

        const buildLocusEntry = (gene) => {
            const notations = (gene.combinations || []).map(c => c.notation);
            const phenotypeMap = {};
            (gene.combinations || []).forEach(c => {
                phenotypeMap[c.notation] = {
                    phenotype: c.phenotype || null,
                    carrier: c.carrier || null,
                    isLethal: c.isLethal || false
                };
            });
            return { name: gene.name, combinations: notations, phenotypeMap };
        };

        // Process color/pattern genes
        if (geneticsData.genes && Array.isArray(geneticsData.genes)) {
            geneticsData.genes.forEach(gene => {
                geneLoci[resolveKey(gene.symbol)] = buildLocusEntry(gene);
            });
        }

        // Process marking genes
        if (geneticsData.markingGenes && Array.isArray(geneticsData.markingGenes)) {
            geneticsData.markingGenes.forEach(gene => {
                geneLoci[resolveKey(gene.symbol)] = buildLocusEntry(gene);
            });
        }

        // Process coat/texture genes
        if (geneticsData.coatGenes && Array.isArray(geneticsData.coatGenes)) {
            geneticsData.coatGenes.forEach(gene => {
                geneLoci[resolveKey(gene.symbol)] = buildLocusEntry(gene);
            });
        }

        // Process other genes
        if (geneticsData.otherGenes && Array.isArray(geneticsData.otherGenes)) {
            geneticsData.otherGenes.forEach(gene => {
                geneLoci[resolveKey(gene.symbol)] = buildLocusEntry(gene);
            });
        }

        res.status(200).json({
            speciesName: geneticsData.speciesName,
            version: geneticsData.version,
            geneLoci: geneLoci,
            phenotypeRules: geneticsData.phenotypeRules || null
        });
    } catch (error) {
        console.error('Error fetching genetics data:', error);
        res.status(500).json({ message: 'Internal server error.' });
    }
});

// --- Calculate COI for a public animal (no auth required) ---
// GET /api/public/animal/:id_public/inbreeding
router.get('/animal/:id_public/inbreeding', async (req, res) => {
    try {
        const { id_public } = req.params;
        const generations = parseInt(req.query.generations) || 50;

        const fetchAnimal = async (animalId) => {
            let animal = await Animal.findOne({ id_public: animalId }).lean();
            if (!animal) {
                animal = await PublicAnimal.findOne({ id_public: animalId }).lean();
            }
            return animal;
        };

        const result = await calculateInbreedingCoefficientWithDiagnostics(id_public, fetchAnimal, generations);

        res.status(200).json({ id_public, inbreedingCoefficient: result.inbreedingCoefficient, commonAncestorCount: result.commonAncestorCount });
    } catch (error) {
        console.error('Error calculating public inbreeding:', error);
        res.status(500).json({ message: 'Internal server error while calculating inbreeding.' });
    }
});

// GET /api/public/litters/user/:id_public
// Returns litters marked isDisplayLitter for a given user.
router.get('/litters/user/:id_public', async (req, res) => {
    try {
        const { id_public } = req.params;
        const profile = await PublicProfile.findOne({ id_public }).select('userId_backend').lean();
        if (!profile) return res.status(404).json({ message: 'User not found.' });
        const litters = await Litter.find({ creatorId: profile.userId_backend, isDisplayLitter: true })
            .select('litter_id_public breedingPairCodeName sireId_public sirePrefixName damId_public damPrefixName isPlanned birthDate birthDateUnknown pregnancyDate expectedDueDate matingDate litterSizeBorn maleCount femaleCount unknownCount notes images inbreedingCoefficient')
            .sort({ isPlanned: -1, birthDate: -1 })
            .lean();

        // Enrich each litter with parent data; only include litters where both parents are public
        const parentIds = [...new Set(
            litters.flatMap(l => [l.sireId_public, l.damId_public].filter(Boolean))
        )];
        let enrichedLitters = litters;
        if (parentIds.length) {
            const parentFields = { id_public: 1, prefix: 1, name: 1, suffix: 1, imageUrl: 1, photoUrl: 1, gender: 1, color: 1, species: 1 };
            const [publicAnimals, privateAnimals] = await Promise.all([
                PublicAnimal.find({ id_public: { $in: parentIds } }, parentFields).lean(),
                Animal.find({ id_public: { $in: parentIds } }, parentFields).lean(),
            ]);
            // Build map (publicAnimals overwrite private if both exist)
            const parentMap = {};
            for (const a of [...privateAnimals, ...publicAnimals]) parentMap[a.id_public] = a;
            const publicParentSet = new Set(publicAnimals.map(a => a.id_public));
            // Only surface litters where both parents are in the public collection
            enrichedLitters = litters.filter(l =>
                l.sireId_public && l.damId_public &&
                publicParentSet.has(l.sireId_public) &&
                publicParentSet.has(l.damId_public)
            );
            for (const l of enrichedLitters) {
                if (parentMap[l.sireId_public]) l.sireAnimal = parentMap[l.sireId_public];
                if (parentMap[l.damId_public])  l.damAnimal  = parentMap[l.damId_public];
            }
        }

        res.status(200).json(enrichedLitters);
    } catch (error) {
        console.error('Error fetching public litters:', error);
        res.status(500).json({ message: 'Internal server error.' });
    }
});

// GET /api/public/ratings/:id_public
// Returns aggregate rating + recent reviews for a breeder (public, no auth required)
router.get('/ratings/:id_public', async (req, res) => {
    try {
        const { id_public } = req.params;
        const [agg, ratings] = await Promise.all([
            BreederRating.aggregate([
                { $match: { targetId_public: id_public } },
                { $group: { _id: null, average: { $avg: '$score' }, count: { $sum: 1 },
                    dist: { $push: '$score' } } }
            ]),
            BreederRating.find({ targetId_public: id_public })
                .sort({ createdAt: -1 })
                .limit(50)
                .select('_id raterId_public raterName score comment createdAt')
                .lean()
        ]);
        const summary = agg[0] || { average: 0, count: 0, dist: [] };
        // Build score distribution 1-5
        const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
        for (const s of summary.dist) distribution[s] = (distribution[s] || 0) + 1;
        res.status(200).json({
            average: summary.count ? Math.round(summary.average * 10) / 10 : 0,
            count: summary.count,
            distribution,
            ratings,
        });
    } catch (err) {
        console.error('Error fetching public ratings:', err);
        res.status(500).json({ message: 'Internal server error.' });
    }
});

// GET /api/public/animals/recent-available - Get recently added available animals
router.get('/animals/recent-available', async (req, res) => {
    try {
        const limit = Math.min(parseInt(req.query.limit || '50', 10), 100);
        const { creatorIds } = req.query;

        const query = {
            isDisplay: true,
            $or: [
                { isForSale: true },
                { availableForBreeding: true }
            ]
        };

        // Filter by owner IDs if provided
        if (creatorIds) {
            const creatorIdArray = creatorIds.split(',').map(id => id.trim()).filter(Boolean);
            if (creatorIdArray.length > 0) {
                query.creatorId_public = { $in: creatorIdArray };
            }
        }

        console.log('[recent-available] query:', JSON.stringify(query));
        const animals = await PublicAnimal.find(query)
        .sort({ _id: -1 })
        .limit(limit)
        .lean();

        res.status(200).json(animals);
    } catch (error) {
        console.error('Error fetching recent available animals:', error);
        res.status(500).json({ message: 'Failed to fetch recent available animals' });
    }
});

// GET /api/public/animals/recent-edits - Get recently edited animals (filtered by IDs)
router.get('/animals/recent-edits', async (req, res) => {
    try {
        const { ids } = req.query;
        
        if (!ids) {
            return res.status(400).json({ message: 'ids query parameter required' });
        }

        const idArray = ids.split(',').filter(id => id.trim());
        
        if (idArray.length === 0) {
            return res.status(200).json([]);
        }

        // Get animals sorted by most recently updated
        const animals = await PublicAnimal.find({
            id_public: { $in: idArray }
        })
        .sort({ updatedAt: -1 })
        .limit(20)
        .lean();

        res.status(200).json(animals);
    } catch (error) {
        console.error('Error fetching recently edited animals:', error);
        res.status(500).json({ message: 'Failed to fetch recently edited animals' });
    }
});

// GET /api/public/resources - list all helpful external resource links (no auth required)
router.get('/resources', async (req, res) => {
    try {
        const { Resource } = require('../database/models');
        const resources = await Resource.find({}).sort({ title: 1 }).lean();
        res.status(200).json(resources);
    } catch (error) {
        console.error('Error fetching resources:', error);
        res.status(500).json({ message: 'Failed to fetch resources' });
    }
});



module.exports = router;