﻿﻿﻿﻿﻿const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { assertCleanText } = require('../utils/profanityFilter');
const { computeIsInTreatment, computeHealthStatus } = require('../utils/healthStatusSync');
const { logFieldEdits, logCareUpdates, logAnimalCreated } = require('../utils/animalLogger');
const { resyncAnimalToPublic } = require('../utils/syncPublicAnimals');
const { isAutoWeaningUser } = require('../utils/autoWeaningDate');
const { calculateLifeStageFromBirthDate } = require('../utils/lifeStageUtils');

const {
    User,
    PublicProfile,
    Animal,
    PublicAnimal,
    Litter,
    Counter,
    Notification
} = require('./models.js'); // Finds /app/database/models.js 

// Load environment variables (Only JWT secret and constants are read here)
const JWT_SECRET = process.env.JWT_SECRET || 'your_default_jwt_secret_please_change_me';
const SALT_ROUNDS = 10;
const JWT_LIFETIME = '1d';
const JWT_LIFETIME_KEEP_SIGNED_IN = '30d';

const enforceCleanFields = (payload = {}, fieldLabelMap = {}) => {
    Object.entries(fieldLabelMap).forEach(([field, label]) => {
        const value = payload[field];
        if (typeof value === 'string') {
            assertCleanText(value, label);
            payload[field] = value.trim();
        }
    });
};

const enforceCleanArrayFields = (values, label) => {
    if (!Array.isArray(values)) return;
    values.forEach((value, idx) => {
        if (typeof value === 'string') {
            assertCleanText(value, `${label} #${idx + 1}`);
            values[idx] = value.trim();
        }
    });
};

const enforceCleanNestedArrayFields = (items, nestedKey, labelPrefix) => {
    if (!Array.isArray(items)) return;
    items.forEach((item, idx) => {
        if (item && typeof item[nestedKey] === 'string') {
            assertCleanText(item[nestedKey], `${labelPrefix} #${idx + 1}`);
            item[nestedKey] = item[nestedKey].trim();
        }
    });
};

const USER_TEXT_FIELDS = {
    personalName: 'personal name',
    breederName: 'breeder name',
    country: 'country',
    state: 'state',
    bio: 'bio'
};

const ANIMAL_TEXT_FIELDS = {
    name: 'animal name',
    prefix: 'animal prefix',
    suffix: 'animal suffix',
    species: 'animal species',
    gender: 'animal gender',
    breederAssignedId: 'registry identifier',
    breederId_public: 'breeder id',
    manualBreederName: 'manual breeder name',
    status: 'animal status',
    color: 'animal color',
    coat: 'animal coat',
    earset: 'earset',
    manualownerName: 'keeper name',
    remarks: 'animal remarks',
    geneticCode: 'genetic code',
    lifeStage: 'life stage',
    microchipNumber: 'microchip number',
    pedigreeRegistrationId: 'pedigree registration id',
    ringId: 'ring ID',
    eartagNumber: 'ear tag number',
    breed: 'breed',
    strain: 'strain',
    origin: 'origin',
    dietType: 'diet type',
    feedingSchedule: 'feeding schedule',
    supplements: 'supplements',
    housingType: 'housing type',
    bedding: 'bedding',
    temperatureRange: 'temperature range',
    humidity: 'humidity',
    lighting: 'lighting',
    noise: 'noise notes',
    enrichment: 'enrichment',
    temperament: 'temperament',
    handlingTolerance: 'handling tolerance',
    socialStructure: 'social structure',
    activityCycle: 'activity cycle',
    causeOfDeath: 'cause of death',
    necropsyResults: 'necropsy results',
    insurance: 'insurance',
    legalStatus: 'legal status',
    vaccinations: 'vaccination notes',
    dewormingRecords: 'deworming records',
    parasiteControl: 'parasite control',
    medicalConditions: 'medical conditions',
    allergies: 'allergies',
    medications: 'medications',
    medicalProcedures: 'medical procedures',
    labResults: 'lab results',
    vetVisits: 'veterinary visits',
    sheddingRecords: 'shedding record notes',
    moltingRecords: 'molting record notes',
    waterParameterChecks: 'water quality check notes',
    primaryVet: 'primary veterinarian',
    heatStatus: 'heat status',
    matingDates: 'mating dates',
    // Universal appearance fields
    markings: 'markings',
    eyeColor: 'eye color',
    body: 'body',
    weight: 'weight',
    length: 'length',
    carrierTraits: 'carrier traits'
};

const enforceCleanAnimalText = (animalData = {}) => {
    enforceCleanFields(animalData, ANIMAL_TEXT_FIELDS);
    enforceCleanArrayFields(animalData.tags, 'animal tag');
    enforceCleanNestedArrayFields(animalData.keeperHistory, 'name', 'ownership entry');
    enforceCleanNestedArrayFields(animalData.growthRecords, 'notes', 'growth record note');
};

/**
 * Utility function to get the next auto-incrementing public ID with prefix.
 * @param {string} name - The identifier (e.g., 'userId' or 'animalId').
 * @returns {Promise<string>} The next sequence ID with prefix (CTU for users, CTC for animals).
 */
const getNextSequence = async (name) => {
    const ret = await Counter.findByIdAndUpdate(
        { _id: name },
        { $inc: { seq: 1 } },
        { new: true, upsert: true, setDefaultsOnInsert: true }
    );
    // If we inserted (upsert: true), the first ID will be 1001, which is correct (default seq is 1000).
    let prefix = 'CTC'; // Default for animals
    if (name === 'userId') prefix = 'CTU';
    if (name === 'litterId') prefix = 'CTL';
    return prefix + ret.seq;
};

// --- DATABASE CONNECTION ---
/**
 * Connects to the MongoDB database using the URI passed from index.js.
 * @param {string} uri - The MongoDB connection URI.
 */
const connectDB = async (uri) => { 
    if (!uri) { 
        throw new Error("MONGODB_URI not found in environment variables. Cannot connect to database.");
    }
    try {
        await mongoose.connect(uri, {
            // These options are now default in Mongoose 6+ but helpful to keep in mind
            // useNewUrlParser: true,
            // useUnifiedTopology: true,
        });
        console.log('MongoDB Connected successfully!');
    } catch (err) {
        console.error('MongoDB connection error:', err.message);
        // Exit process with failure
        process.exit(1);
    }
};


// --- AUTHENTICATION & USER SERVICE FUNCTIONS ---

/**
 * Registers a new user.
 */
const registerUser = async (userData) => {
    enforceCleanFields(userData, USER_TEXT_FIELDS);
    
    // Check if IP is banned (if IP is provided)
    if (userData.ip) {
        const bannedUser = await User.findOne({ 
            bannedIP: userData.ip,
            banType: 'ip-ban'
        });
        if (bannedUser) {
            throw new Error('This IP address has been banned from creating accounts.');
        }
    }
    
    // 1. Hash password
    const salt = await bcrypt.genSalt(SALT_ROUNDS);
    const hashedPassword = await bcrypt.hash(userData.password, salt);

    // 2. Get next public ID for the user
    const id_public = await getNextSequence('userId');

    // 3. Create User record (private data)
    const user = new User({
        id_public,
        email: userData.email,
        password: hashedPassword,
        personalName: userData.personalName,
        showPersonalName: true, // New users show their Personal Name by default (opt-out, not opt-in)
        breederName: userData.breederName || userData.personalName,
        showBreederName: userData.showBreederName || false,
        allowMessages: true, // Enable messages by default
        emailNotificationPreference: 'none', // Disable email notifications by default
        role: 'user', // All new users start as regular users
        monthlyDonationActive: false, // New users start without donation badges
        lastDonationDate: null, // New users have no donation history
    });
    await user.save();

    // 4. Create PublicProfile record (public data)
    const publicProfile = new PublicProfile({
        userId_backend: user._id,
        id_public: user.id_public,
        personalName: user.personalName,
        showPersonalName: user.showPersonalName !== undefined ? user.showPersonalName : true,
        breederName: user.breederName,
        showBreederName: user.showBreederName,
        profileImage: user.profileImage,
        createdAt: user.creationDate || new Date(), // Set member since date
        email: user.email,
        showEmailPublic: user.showEmailPublic || false,
        websiteURL: user.websiteURL || null,
        showWebsiteURL: user.showWebsiteURL || false,
        socialMediaURL: user.socialMediaURL || null,
        showSocialMediaURL: user.showSocialMediaURL || false,
        allowMessages: true, // Enable messages by default
        emailNotificationPreference: 'none', // Disable email notifications by default
        monthlyDonationActive: false, // New users start without donation badges
        lastDonationDate: null, // New users have no donation history
    });
    await publicProfile.save();

    // 5. Generate JWT Token
    const payload = { user: { id: user.id } };
    const token = jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_LIFETIME });

    // Return the token and a safe version of the user profile
    const userProfile = {
        id_public: user.id_public,
        email: user.email,
        recoveryEmail: user.recoveryEmail || null,
        recoveryEmailVerified: !!user.recoveryEmailVerified,
        role: user.role,
        personalName: user.personalName,
        showPersonalName: user.showPersonalName,
        breederName: user.breederName,
        showBreederName: user.showBreederName,
        websiteURL: user.websiteURL,
        showWebsiteURL: user.showWebsiteURL,
        socialMediaURL: user.socialMediaURL,
        showSocialMediaURL: user.showSocialMediaURL,
        showEmailPublic: user.showEmailPublic,
        profileImage: user.profileImage,
        creationDate: user.creationDate,
        allowMessages: user.allowMessages,
        emailNotificationPreference: user.emailNotificationPreference,
        country: user.country,
        state: user.state,
    };
    
    return { token, userProfile };
};

/**
 * Logs in a user.
 */
const loginUser = async (rawEmail, password, req, keepSignedIn = false) => {
    // 1. Find user by email, explicitly requesting the password field.
    // Emails are stored lowercased/trimmed; normalise so "Name@Mail.com " still matches.
    const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : rawEmail;
    const user = await User.findOne({ email }).select('+password');

    if (!user) {
        throw new Error('Invalid credentials: User not found.');
    }

    // 2. Check account status - prevent login if suspended or banned
    if (user.accountStatus === 'banned') {
        const banTypeLabel = user.banType === 'ip-ban' ? ' (IP Ban)' : '';
        throw new Error(`Account banned: ${user.banReason || 'Your account has been permanently banned.'}${banTypeLabel}`);
    }

    // Check IP ban if applicable
    if (user.banType === 'ip-ban' && user.bannedIP && user.bannedIP !== 'pending-capture-on-next-login') {
        const currentIP = req?.ip || req?.connection?.remoteAddress || 'unknown';
        if (user.bannedIP === currentIP) {
            throw new Error(`Login blocked: This IP address has been banned from accessing your account.`);
        }
    }

    // Capture user's IP for future IP ban enforcement
    if (!user.lastLoginIP && req) {
        const userIP = req.ip || req.connection?.remoteAddress || req.socket?.remoteAddress;
        if (userIP) {
            user.lastLoginIP = userIP;
        }
    }

    if (user.accountStatus === 'suspended') {
        // Check if suspension has expired
        if (user.suspensionExpiry && new Date() > new Date(user.suspensionExpiry)) {
            // Auto-reactivate if expiry passed
            console.log('[LOGIN] Suspension expired for user:', { 
                email: user.email, 
                suspensionExpiry: user.suspensionExpiry,
                suspensionReason: user.suspensionReason
            });
            user.accountStatus = 'normal';
            user.suspensionReason = null;
            user.suspensionDate = null;
            user.suspensionExpiry = null;
            await user.save();
            
            // Log suspension auto-lift to audit
            const { createAuditLog } = require('../utils/auditLogger');
            await createAuditLog({
                moderatorId: null,
                moderatorEmail: 'system',
                action: 'suspension_lifted',
                targetType: 'user',
                targetId: user._id,
                details: { 
                    reason: 'Automatic lift - suspension expiry time reached',
                    previousReason: user.suspensionReason || null
                },
                reason: 'Automatic suspension expiry',
                ipAddress: null,
                userAgent: null
            });
        } else {
            // Still suspended
            const expiryTime = user.suspensionExpiry 
                ? Math.ceil((new Date(user.suspensionExpiry) - new Date()) / 1000) 
                : null;
            const expiryTimestamp = user.suspensionExpiry ? new Date(user.suspensionExpiry).getTime() : null;
            
            // Format expiry time as hours and minutes
            let expiryTimeStr = '';
            if (expiryTime) {
                const hours = Math.floor(expiryTime / 3600);
                const minutes = Math.floor((expiryTime % 3600) / 60);
                if (hours > 0 && minutes > 0) {
                    expiryTimeStr = `Expires in ${hours} hour(s) ${minutes} minute(s).`;
                } else if (hours > 0) {
                    expiryTimeStr = `Expires in ${hours} hour(s).`;
                } else if (minutes > 0) {
                    expiryTimeStr = `Expires in ${minutes} minute(s).`;
                }
            }
            
            throw new Error(`Account suspended: ${user.suspensionReason || 'Your account has been suspended.'} ${expiryTimeStr} ${expiryTimestamp ? `ExpiryTimestamp: ${expiryTimestamp}` : ''}`);
        }
    }

    // 3. Compare password.
    // Restored accounts have no password hash at all (hashes are stripped from backups).
    // bcrypt.compare() throws on a missing hash, which surfaced as a generic 500 instead of
    // the "reset your password" message, so treat it as a normal credential failure.
    if (!user.password) {
        throw new Error('Invalid credentials: Password reset required.');
    }
    const isMatch = await bcrypt.compare(password, user.password);

    if (!isMatch) {
        throw new Error('Invalid credentials: Password mismatch.');
    }

    // Update last login timestamp and IP
    const userIP = req?.ip || req?.connection?.remoteAddress || req?.socket?.remoteAddress || null;
    user.last_login = new Date();
    if (userIP) {
        user.last_login_ip = userIP;
    }
    await user.save();

    // 4. Generate JWT Token
    const payload = { user: { id: user.id } }; // Use user.id (internal _id)
    const token = jwt.sign(payload, JWT_SECRET, { expiresIn: keepSignedIn ? JWT_LIFETIME_KEEP_SIGNED_IN : JWT_LIFETIME });

    // 5. Return the token and a safe version of the user profile
    const userProfile = await getUserProfileById(user.id);

    return { token, userProfile };
};

/**
 * Fetches user profile data by internal MongoDB _id.
 */
const getUserProfileById = async (appUserId_backend) => {
    // We do NOT select the password here as it is marked as `select: false` in the schema
    const user = await User.findById(appUserId_backend);

    if (!user) {
        throw new Error('User profile not found.');
    }

    // Also fetch PublicProfile for flags that live there (e.g. hasSeenProfileSetupGuide)
    const publicProfile = await PublicProfile.findOne({ userId_backend: appUserId_backend }).lean();

    // Return a clean, non-sensitive object
    return {
        _id: user._id, // Include internal ID for activity logging
        id_public: user.id_public,
        email: user.email,
        recoveryEmail: user.recoveryEmail || null,
        recoveryEmailVerified: !!user.recoveryEmailVerified,
        role: user.role,
        personalName: user.personalName,
        showPersonalName: user.showPersonalName,
        breederName: user.breederName,
        showBreederName: user.showBreederName,
        websiteURL: user.websiteURL,
        showWebsiteURL: user.showWebsiteURL,
        socialMediaURL: user.socialMediaURL,
        showSocialMediaURL: user.showSocialMediaURL,
        showEmailPublic: user.showEmailPublic,
        allowMessages: user.allowMessages !== undefined ? user.allowMessages : true,
        emailNotificationPreference: user.emailNotificationPreference || 'none',
        country: user.country,
        state: user.state,
        bio: user.bio,
        showBio: user.showBio !== undefined ? user.showBio : true,
        showStatsTab: user.showStatsTab !== undefined ? user.showStatsTab : true,
        uiMode: user.uiMode || 'full',
        // Whether the auto-calculated due/weaning dates are enabled for this account at all
        // (drives whether Litter Management shows the on/off switches).
        autoCalcAvailable: isAutoWeaningUser(user.id_public),
        profileImage: user.profileImage,
        creationDate: user.creationDate,
        warningCount: user.warningCount || 0,
        warnings: user.warnings || [],
        accountStatus: user.accountStatus || 'normal',
        ownedAnimals: user.ownedAnimals, // Array of internal animal IDs
        ownedLitters: user.ownedLitters, // Array of internal litter IDs
        // Flags stored on PublicProfile
        hasSeenProfileSetupGuide: publicProfile?.hasSeenProfileSetupGuide || false,

        // Android Play Store closed-testing opt-in (see routes/androidBetaRoutes.js)
        androidBetaOptIn: {
            googleEmail: user.androidBetaOptIn?.googleEmail || null,
            submittedAt: user.androidBetaOptIn?.submittedAt || null,
        },
        // Push notifications
        hasPushSubscriptions: (user.pushSubscriptions || []).length > 0,
        pushCategoryPreferences: user.pushCategoryPreferences ? Object.fromEntries(user.pushCategoryPreferences) : {},
        // Breeder info (stored on PublicProfile)
        breederInfo: publicProfile?.breederInfo || {},
        // UI preferences
        uiPreferences: {
            defaultAnimalView: user.uiPreferences?.defaultAnimalView || 'list',
            enclosureShowUnowned: user.uiPreferences?.enclosureShowUnowned !== false,
            enclosureShowAvailable: user.uiPreferences?.enclosureShowAvailable !== false,
            enclosureShowBooked: user.uiPreferences?.enclosureShowBooked !== false,
            enclosureShowRehomed: user.uiPreferences?.enclosureShowRehomed === true,
            hiddenFormSections: user.uiPreferences?.hiddenFormSections || {},
            autoCalcDueDate: user.uiPreferences?.autoCalcDueDate !== false,
            autoCalcWeaningDate: user.uiPreferences?.autoCalcWeaningDate !== false,
        },
    };
};

/**
 * Updates a user's profile information.
 */
const updateUserProfile = async (appUserId_backend, updates) => {
    enforceCleanFields(updates, USER_TEXT_FIELDS);
    // Find the user by ID
    const user = await User.findById(appUserId_backend);

    if (!user) {
        throw new Error('User not found.');
    }

    // Apply allowed updates
    if (updates.personalName !== undefined) {
        user.personalName = updates.personalName;
        // Update public profile personalName simultaneously - use id_public to match correct record
        await PublicProfile.updateOne({ id_public: user.id_public }, { personalName: updates.personalName });
    }
    if (updates.showPersonalName !== undefined) {
        user.showPersonalName = updates.showPersonalName;
        // Update public profile showPersonalName simultaneously - use id_public to match correct record
        await PublicProfile.updateOne({ id_public: user.id_public }, { showPersonalName: updates.showPersonalName });
    }
    if (updates.breederName !== undefined) {
        user.breederName = updates.breederName;
        // Update public profile name simultaneously - use id_public to match correct record
        await PublicProfile.updateOne({ id_public: user.id_public }, { breederName: updates.breederName });
    }
    if (updates.showBreederName !== undefined) {
        console.log('[updateUserProfile] Setting showBreederName to:', updates.showBreederName, 'Type:', typeof updates.showBreederName);
        console.log('[updateUserProfile] User._id:', user._id, 'User id_public:', user.id_public);
        user.showBreederName = updates.showBreederName;
        // Update public profile showBreederName simultaneously - use id_public to match the correct record
        const publicUpdateResult = await PublicProfile.updateOne(
            { id_public: user.id_public }, 
            { showBreederName: updates.showBreederName }
        );
        console.log('[updateUserProfile] PublicProfile update result:', publicUpdateResult);
        
        // Verify the update
        const verifyProfile = await PublicProfile.findOne({ id_public: user.id_public }).lean();
        console.log('[updateUserProfile] Verified PublicProfile showBreederName:', verifyProfile?.showBreederName, 'id_public:', verifyProfile?.id_public);
    }
    if (updates.websiteURL !== undefined) {
        user.websiteURL = updates.websiteURL;
        // Update public profile websiteURL simultaneously
        await PublicProfile.updateOne({ id_public: user.id_public }, { websiteURL: updates.websiteURL });
    }
    if (updates.showWebsiteURL !== undefined) {
        user.showWebsiteURL = updates.showWebsiteURL;
        // Update public profile showWebsiteURL simultaneously
        await PublicProfile.updateOne({ id_public: user.id_public }, { showWebsiteURL: updates.showWebsiteURL });
    }
    if (updates.socialMediaURL !== undefined) {
        if (updates.socialMediaURL && updates.socialMediaURL.length > 500) throw new Error('Social media URL too long');
        user.socialMediaURL = updates.socialMediaURL;
        await PublicProfile.updateOne({ id_public: user.id_public }, { socialMediaURL: updates.socialMediaURL });
    }
    if (updates.showSocialMediaURL !== undefined) {
        user.showSocialMediaURL = updates.showSocialMediaURL;
        await PublicProfile.updateOne({ id_public: user.id_public }, { showSocialMediaURL: updates.showSocialMediaURL });
    }
    if (updates.showEmailPublic !== undefined) {
        user.showEmailPublic = updates.showEmailPublic;
        // Update public profile showEmailPublic and email simultaneously
        await PublicProfile.updateOne({ id_public: user.id_public }, { 
            showEmailPublic: updates.showEmailPublic,
            email: user.email // Also sync the email field
        });
    }
    if (updates.allowMessages !== undefined) {
        const parsedAllowMessages = (value) => {
            if (value === undefined || value === null) return undefined;
            if (typeof value === 'string') {
                const lower = value.toLowerCase();
                if (lower === 'true') return true;
                if (lower === 'false') return false;
            }
            return Boolean(value);
        };

        const allowMessagesBool = parsedAllowMessages(updates.allowMessages);
        if (allowMessagesBool !== undefined) {
            user.allowMessages = allowMessagesBool;
            // Store in public profile as well
            await PublicProfile.updateOne({ id_public: user.id_public }, { allowMessages: allowMessagesBool });
        }
    }
    if (updates.profileImage !== undefined) {
        user.profileImage = updates.profileImage;
        // Update public profile image simultaneously - use id_public to match correct record
        await PublicProfile.updateOne({ id_public: user.id_public }, { profileImage: updates.profileImage });
    }
    if (updates.allowMessages !== undefined) {
        user.allowMessages = updates.allowMessages;
    }
    if (updates.emailNotificationPreference !== undefined) {
        const validOptions = ['none', 'all', 'requestsOnly', 'messagesOnly'];
        if (validOptions.includes(updates.emailNotificationPreference)) {
            user.emailNotificationPreference = updates.emailNotificationPreference;
            // Update public profile as well
            await PublicProfile.updateOne({ id_public: user.id_public }, { emailNotificationPreference: updates.emailNotificationPreference });
        }
    }
    if (updates.country !== undefined) {
        user.country = updates.country;
        // Update public profile as well
        await PublicProfile.updateOne({ id_public: user.id_public }, { country: updates.country });
    }
    if (updates.state !== undefined) {
        user.state = updates.state;
        // Update public profile as well
        await PublicProfile.updateOne({ id_public: user.id_public }, { state: updates.state });
    }
    if (updates.bio !== undefined) {
        console.log('[updateUserProfile] Setting bio to:', updates.bio, 'Type:', typeof updates.bio);
        user.bio = updates.bio;
        // Update public profile as well
        const bioUpdateResult = await PublicProfile.updateOne({ id_public: user.id_public }, { bio: updates.bio });
        console.log('[updateUserProfile] PublicProfile bio update result:', bioUpdateResult);
    }
    if (updates.showBio !== undefined) {
        console.log('[updateUserProfile] Setting showBio to:', updates.showBio, 'Type:', typeof updates.showBio);
        user.showBio = updates.showBio;
        // Update public profile as well
        const showBioUpdateResult = await PublicProfile.updateOne({ id_public: user.id_public }, { showBio: updates.showBio });
        console.log('[updateUserProfile] PublicProfile showBio update result:', showBioUpdateResult);
    }
    if (updates.showStatsTab !== undefined) {
        user.showStatsTab = updates.showStatsTab;
        await PublicProfile.updateOne({ id_public: user.id_public }, { showStatsTab: updates.showStatsTab });
    }
    if (updates.uiMode !== undefined) {
        if (!['full', 'lite'].includes(updates.uiMode)) throw new Error('Invalid uiMode value.');
        user.uiMode = updates.uiMode;
    }
    
    if (updates.breederInfo !== undefined && typeof updates.breederInfo === 'object') {
        const BREEDER_INFO_KEYS = ['aboutProgram', 'adoptionRules', 'careRequirements', 'enclosureCare', 'routineCare', 'healthGuarantee', 'waitlistInfo', 'pricingNotes', 'contactPreferences'];
        const MAX_LEN = 2000;
        const MAX_TITLE_LEN = 100;
        const MAX_CUSTOM_FIELDS = 10;
        const sanitized = {};
        for (const key of BREEDER_INFO_KEYS) {
            const val = updates.breederInfo[key];
            if (typeof val === 'string') {
                if (val.length > MAX_LEN) throw new Error(`Breeder info field '${key}' exceeds 2000 character limit.`);
                sanitized[key] = val.trim();
            } else {
                sanitized[key] = '';
            }
        }
        // Process custom fields
        if (Array.isArray(updates.breederInfo.customFields)) {
            if (updates.breederInfo.customFields.length > MAX_CUSTOM_FIELDS) {
                throw new Error(`Cannot have more than ${MAX_CUSTOM_FIELDS} custom fields.`);
            }
            sanitized.customFields = updates.breederInfo.customFields
                .filter(f => f && typeof f.title === 'string' && f.title.trim())
                .map(f => {
                    const title = f.title.trim();
                    const value = typeof f.value === 'string' ? f.value.trim() : '';
                    if (title.length > MAX_TITLE_LEN) throw new Error(`Custom field title '${title}' exceeds 100 character limit.`);
                    if (value.length > MAX_LEN) throw new Error(`Custom field '${title}' value exceeds 2000 character limit.`);
                    return { title, value };
                });
        } else {
            sanitized.customFields = [];
        }
        await PublicProfile.updateOne({ id_public: user.id_public }, { breederInfo: sanitized });
    }

    // Handle donation badge field updates
    if (updates.monthlyDonationActive !== undefined) {
        user.monthlyDonationActive = updates.monthlyDonationActive;
        // Update public profile as well
        await PublicProfile.updateOne({ id_public: user.id_public }, { monthlyDonationActive: updates.monthlyDonationActive });
    }
    if (updates.lastDonationDate !== undefined) {
        user.lastDonationDate = updates.lastDonationDate;
        // Update public profile as well
        await PublicProfile.updateOne({ id_public: user.id_public }, { lastDonationDate: updates.lastDonationDate });
    }

    // Note: Password update would require a separate, secure endpoint that handles current password verification.
    
    console.log('[updateUserProfile] Saving user with bio:', user.bio, 'showBio:', user.showBio);
    await user.save();
    console.log('[updateUserProfile] User saved successfully, bio:', user.bio, 'showBio:', user.showBio);

    // Return the updated, clean profile
    return getUserProfileById(user.id);
};


// --- ANIMAL SERVICE FUNCTIONS ---

/**
 * Adds a new animal to the user's private collection.
 */
/**
 * Notifies the owners of animals/users referenced via sireId_public, damId_public,
 * breederId_public, or ownerId_public whenever a save points one of those links at
 * someone else's record. The link is applied immediately (optimistic); the notified
 * owner can reject it via POST /notifications/:id/reject, which strips the link back
 * off (see notificationRoutes.js). Only fires for links that actually changed in this
 * save, and never for self-links.
 */
const notifyLinkageChanges = async (requesterId_backend, originalAnimal, animal) => {
    try {
        const changed = (field) => !!animal[field] && animal[field] !== (originalAnimal?.[field] || null);
        const sireChanged = changed('sireId_public');
        const damChanged = changed('damId_public');
        const breederChanged = changed('breederId_public');
        const ownerChanged = changed('ownerId_public');
        if (!sireChanged && !damChanged && !breederChanged && !ownerChanged) return;

        const requester = await User.findById(requesterId_backend).select('id_public personalName breederName showBreederName').lean();
        if (!requester) return;
        const requesterName = (requester.showBreederName && requester.breederName) ? requester.breederName : requester.personalName;
        const animalDisplayName = [animal.prefix, animal.name, animal.suffix].filter(Boolean).join(' ') || animal.name;

        const notifyOwner = async ({ targetUserBackendId, targetUserPublicId, type, parentType = null, targetAnimalId_public = null, message }) => {
            if (!targetUserBackendId || targetUserBackendId.toString() === requesterId_backend.toString()) return; // no self-notifications
            const existing = await Notification.findOne({
                userId: targetUserBackendId,
                animalId_public: animal.id_public,
                type,
                status: 'pending',
                parentType,
                targetAnimalId_public,
            });
            if (existing) return; // already pending, don't spam
            await Notification.create({
                userId: targetUserBackendId,
                userId_public: targetUserPublicId,
                type,
                status: 'pending',
                requestedBy_id: requesterId_backend,
                requestedBy_public: requester.id_public,
                requestedBy_name: requesterName,
                animalId_public: animal.id_public,
                animalName: animalDisplayName,
                animalPrefix: animal.prefix || '',
                animalImageUrl: animal.imageUrl || animal.photoUrl || '',
                parentType,
                targetAnimalId_public,
                message,
                read: false,
            });
        };

        if (breederChanged) {
            const breederUser = await User.findOne({ id_public: animal.breederId_public }).select('_id id_public').lean();
            if (breederUser) {
                await notifyOwner({
                    targetUserBackendId: breederUser._id,
                    targetUserPublicId: breederUser.id_public,
                    type: 'breeder_request',
                    message: `${requesterName} has listed you as the breeder of ${animalDisplayName} (${animal.id_public}).`,
                });
            }
        }

        if (ownerChanged) {
            const ownerUser = await User.findOne({ id_public: animal.ownerId_public }).select('_id id_public').lean();
            if (ownerUser) {
                await notifyOwner({
                    targetUserBackendId: ownerUser._id,
                    targetUserPublicId: ownerUser.id_public,
                    type: 'owner_request',
                    message: `${requesterName} has listed you as the owner of ${animalDisplayName} (${animal.id_public}).`,
                });
            }
        }

        if (sireChanged) {
            const sireAnimal = await Animal.findOne({ id_public: animal.sireId_public }).select('creatorId creatorId_public name prefix suffix').lean();
            if (sireAnimal) {
                const sireDisplayName = [sireAnimal.prefix, sireAnimal.name, sireAnimal.suffix].filter(Boolean).join(' ') || sireAnimal.name;
                await notifyOwner({
                    targetUserBackendId: sireAnimal.creatorId,
                    targetUserPublicId: sireAnimal.creatorId_public,
                    type: 'parent_request',
                    parentType: 'sire',
                    targetAnimalId_public: animal.sireId_public,
                    message: `${requesterName} has used your animal ${sireDisplayName} (${animal.sireId_public}) as the sire (father) of ${animalDisplayName} (${animal.id_public}).`,
                });
            }
        }

        if (damChanged) {
            const damAnimal = await Animal.findOne({ id_public: animal.damId_public }).select('creatorId creatorId_public name prefix suffix').lean();
            if (damAnimal) {
                const damDisplayName = [damAnimal.prefix, damAnimal.name, damAnimal.suffix].filter(Boolean).join(' ') || damAnimal.name;
                await notifyOwner({
                    targetUserBackendId: damAnimal.creatorId,
                    targetUserPublicId: damAnimal.creatorId_public,
                    type: 'parent_request',
                    parentType: 'dam',
                    targetAnimalId_public: animal.damId_public,
                    message: `${requesterName} has used your animal ${damDisplayName} (${animal.damId_public}) as the dam (mother) of ${animalDisplayName} (${animal.id_public}).`,
                });
            }
        }
    } catch (err) {
        console.warn('Failed to create linkage notification:', err && err.message ? err.message : err);
    }
};

const addAnimal = async (appUserId_backend, animalData) => {
    const id_public = await getNextSequence('animalId');

    // Normalize parent fields: accept public IDs (string or numeric) and resolve to check ownership
    const resolveParentPublicToBackend = async (pubVal) => {
        if (!pubVal) return null;
        // Try to find by id_public (handles both string CTC1001 and legacy numeric)
        const found = await Animal.findOne({ id_public: pubVal, creatorId: appUserId_backend }).select('_id id_public').lean();
        return found ? { backendId: found._id.toString(), id_public: found.id_public } : null;
    };

    try {
        // Ensure image fields propagate
        if (animalData.imageUrl && !animalData.photoUrl) {
            animalData.photoUrl = animalData.imageUrl;
        }

    } catch (err) {
        console.warn('Parent normalization failed in addAnimal:', err && err.message ? err.message : err);
    }

    enforceCleanAnimalText(animalData);

    // If lifeStage is an empty string, set it to the default 'Unknown' to avoid validation error.
    if (animalData.lifeStage === '') {
        animalData.lifeStage = 'Unknown';
    }
    
    // Auto-calculate lifeStage from birthDate if not provided by user
    // Only override if the lifeStage is still 'Unknown' or empty string
    if (animalData.birthDate) {
        const calculatedStage = calculateLifeStageFromBirthDate(animalData.birthDate, animalData.species);
        // Only auto-fill if user hasn't explicitly set a stage
        if (animalData.lifeStage === 'Unknown' || animalData.lifeStage === '') {
            animalData.lifeStage = calculatedStage;
        }
    } else {
        // No birth date provided - keep lifeStage as-is (Unknown or user-selected)
        animalData.lifeStage = animalData.lifeStage || 'Unknown';
    }
    
    // Clean up invalid data before creating Animal instance
    if (typeof animalData.parasitePreventionSchedule === 'string' && animalData.parasitePreventionSchedule === '') {
        animalData.parasitePreventionSchedule = [];
    }

    // isInTreatment is derived from active medical records, not a manually-set flag.
    animalData.isInTreatment = computeIsInTreatment({ medications: animalData.medications, medicalConditions: animalData.medicalConditions });
    // healthStatus is likewise derived (healthStatusOverride, if set, is applied on top by the frontend).
    animalData.healthStatus = computeHealthStatus({
        quarantineDetails: animalData.quarantineDetails,
        medications: animalData.medications,
        medicalConditions: animalData.medicalConditions,
        allergies: animalData.allergies,
    });

    // Ensure creatorId_public is always present (required by schema)
    // It should be set by the route, but look it up as a fallback
    if (!animalData.creatorId_public) {
        try {
            const owner = await User.findById(appUserId_backend).select('id_public').lean();
            if (owner?.id_public) animalData.creatorId_public = owner.id_public;
        } catch (e) { /* non-fatal */ }
    }

    const newAnimal = new Animal({
        creatorId: appUserId_backend,
        id_public,
        // Default visibility to private if not specified
        isDisplay: false,
        ...animalData,
    });
    console.log('[addAnimal] Creating animal with:', JSON.stringify({ breederAssignedId: newAnimal.breederAssignedId, geneticCode: newAnimal.geneticCode, remarks: newAnimal.remarks }));
    await newAnimal.save();

    // Update the User's ownedAnimals array
    await User.findByIdAndUpdate(appUserId_backend, { $push: { ownedAnimals: newAnimal._id } });

    const saved = newAnimal.toObject();

    await notifyLinkageChanges(appUserId_backend, null, saved);


    // Auto-inherit breeding lines from parents (sire/dam) into this animal's assignment.
    try {
        const user = await User.findById(appUserId_backend);
        if (user) {
            const assignments = user.animalBreedingLines || {};
            const parentIds = [saved.sireId_public, saved.damId_public].filter(Boolean);
            const inherited = new Set();
            for (const pid of parentIds) {
                const lines = assignments[pid];
                if (Array.isArray(lines)) lines.forEach(l => inherited.add(l));
            }
            if (inherited.size > 0) {
                const existing = Array.isArray(assignments[saved.id_public]) ? assignments[saved.id_public] : [];
                const merged = [...new Set([...existing, ...inherited])];
                assignments[saved.id_public] = merged;
                user.animalBreedingLines = assignments;
                await user.save();
            }
        }
    } catch (inheritErr) {
        console.warn('[addAnimal] breeding-line auto-inherit failed:', inheritErr && inheritErr.message ? inheritErr.message : inheritErr);
    }

    // Log the creation itself so it shows up in the animal's Timeline tab.
    await logAnimalCreated({
        userId: appUserId_backend,
        animalId: newAnimal._id,
        animalId_public: saved.id_public,
        name: saved.name,
    });

    return saved;
};

/**
 * Bulk create animals for a user.
 * Each payload is a partial animal document (common fields only); species and creatorId are
 * resolved from the requesting user. Required per payload: `name`.
 *
 * @param {string} appUserId_backend - MongoDB ID of the creating user
 * @param {Array} payloads - Array of animal payload objects
 * @returns {Promise<{ created: Array, errors: Array }>}
 */
const handleBulkCreateAnimals = async (appUserId_backend, payloads = []) => {
    const LIMIT = 100;
    if (payloads.length > LIMIT) {
        return {
            created: [],
            errors: [
                {
                    message: `Batch limit is ${LIMIT} animals. Please split into smaller batches.`,
                },
            ],
        };
    }
    if (payloads.length === 0) {
        return { created: [], errors: [{ message: 'No animals provided.' }] };
    }

    const created = [];
    const errors = [];
    const newIds = [];

    for (const payload of payloads) {
        try {
            if (!payload.name) {
                throw Object.assign(new Error('Name is required.'), { statusCode: 400 });
            }
            if (!payload.species) {
                throw Object.assign(new Error('Species is required.'), { statusCode: 400 });
            }

            // Normalize image fields (photoUrl falls back to imageUrl, like addAnimal).
            if (payload.imageUrl && !payload.photoUrl) {
                payload.photoUrl = payload.imageUrl;
            }

            // Clean text fields (name, species, prefix, etc.).
            enforceCleanAnimalText(payload);

            // Auto-calc lifeStage from birthDate if not explicitly set.
            if (payload.birthDate) {
                const calculatedStage = calculateLifeStageFromBirthDate(payload.birthDate, payload.species);
                if (payload.lifeStage === 'Unknown' || payload.lifeStage === '') {
                    payload.lifeStage = calculatedStage;
                }
            } else {
                payload.lifeStage = payload.lifeStage || 'Unknown';
            }

            // Derive health flags (isInTreatment, healthStatus) like addAnimal does.
            payload.isInTreatment = computeIsInTreatment({
                medications: payload.medications,
                medicalConditions: payload.medicalConditions,
            });
            payload.healthStatus = computeHealthStatus({
                quarantineDetails: payload.quarantineDetails,
                medications: payload.medications,
                medicalConditions: payload.medicalConditions,
                allergies: payload.allergies,
            });

            // Ensure creatorId_public is always present (required by schema).
            if (!payload.creatorId_public) {
                try {
                    const owner = await User.findById(appUserId_backend).select('id_public').lean();
                    if (owner?.id_public) payload.creatorId_public = owner.id_public;
                } catch (e) {
                    /* non-fatal */
                }
            }

            // Create and save the animal (id_public is auto-generated per item via counter).
            const newAnimal = new Animal({
                creatorId: appUserId_backend,
                id_public: await getNextSequence('animalId'),
                isDisplay: false,
                ...payload,
            });
            await newAnimal.save();

            // Track IDs for one batched $push into User.ownedAnimals.
            newIds.push(newAnimal._id);
            created.push(newAnimal.toObject());
        } catch (err) {
            // Isolate per-item failures; continue with the rest of the batch.
            errors.push({ message: err.message, code: err.statusCode || 500 });
        }
    }

    // Batch-update the user's ownedAnimals array in one update.
    if (newIds.length > 0) {
        await User.findByIdAndUpdate(appUserId_backend, { $push: { ownedAnimals: { $each: newIds } } });
    }

    // Log each creation to the animal's timeline.
    for (const animal of created) {
        await logAnimalCreated({
            userId: appUserId_backend,
            animalId: animal._id,
            animalId_public: animal.id_public,
            name: animal.name,
        });
    }

    return { created, errors };
};



/**
 * Gets a list of animals owned by the logged-in user.
 */
const getUsersAnimals = async (appUserId_backend, filters = {}) => {
    // Check if user wants only owned animals (not view-only)
    const onlyOwned = filters.isOwned === 'true' || filters.isOwned === true;
    // Check if user wants archived animals (default: exclude archived)
    const includeArchived = filters.includeArchived === 'true' || filters.includeArchived === true;
    
    // Start with base query
    let baseQuery;
    if (onlyOwned) {
        // "My Animals" filter: Only animals the user created AND marked as owned (isOwned: true)
        // Excludes view-only animals (transferred animals), archived animals, and stubs
        baseQuery = {
            creatorId: appUserId_backend,
            isOwned: true,
            isStub: { $ne: true }
        };
        if (!includeArchived) {
            baseQuery.archived = { $ne: true };
        }
    } else {
        // "All Animals" filter: All animals the user created OR received as view-only
        baseQuery = {
            $or: [
            { creatorId: appUserId_backend },
                // Animals transferred TO the user (view-only access)
                { 
                    viewOnlyForUsers: appUserId_backend,
                    hiddenForUsers: { $ne: appUserId_backend } // Exclude hidden view-only animals
                },
                // Animals transferred OUT by the user (original owner, but no longer current owner)
                {
                originalCreatorId: appUserId_backend,
                creatorId: { $ne: appUserId_backend }
                } 
            ],
            isStub: { $ne: true }
        };
        if (!includeArchived) {
            baseQuery.archived = { $ne: true };
        }
    }

    const query = { ...baseQuery };

    // Apply filters from query params
    if (filters.id_public !== undefined) {
        // Handle both string (CTC1001) and legacy numeric IDs
        query.id_public = filters.id_public;
    }
    if (filters.name) {
        // Search in name, prefix, breederAssignedId (registry code), id_public, and tags fields (case-insensitive)
        // Combine with base $or using $and
        const regex = new RegExp(filters.name, 'i');
        const nameQuery = {
            $or: [
                { name: { $regex: filters.name, $options: 'i' } },
                { prefix: { $regex: filters.name, $options: 'i' } },
                { suffix: { $regex: filters.name, $options: 'i' } },
                { breederAssignedId: { $regex: filters.name, $options: 'i' } },
                { id_public: { $regex: filters.name, $options: 'i' } },
                { tags: regex }
            ]
        };
        query.$and = [baseQuery, nameQuery];
        delete query.$or; // Remove the top-level $or since we're using $and
    }
    if (filters.gender) query.gender = filters.gender;
    if (filters.species) query.species = filters.species;
    if (filters.status) {
        // Special handling for "Sold" status - it should match view-only animals
        if (filters.status === 'Sold') {
            query.viewOnlyForUsers = appUserId_backend;
            query.hiddenForUsers = { $ne: appUserId_backend };
        } else {
            query.status = filters.status;
        }
    }
    // Remove the isOwned filter since it's already handled in baseQuery
    if (filters.isPregnant !== undefined) {
        query.isPregnant = filters.isPregnant === 'true' || filters.isPregnant === true;
    }
    if (filters.isNursing !== undefined) {
        query.isNursing = filters.isNursing === 'true' || filters.isNursing === true;
    }
    if (filters.isInMating !== undefined) {
        query.isInMating = filters.isInMating === 'true' || filters.isInMating === true;
    }
    if (filters.birthdateBefore) {
        // Only show animals born before/on the specified date (for parent selection)
        // Also include animals with no birthDate (unknown DOB can't exclude them)
        const dt = new Date(filters.birthdateBefore);
        if (!isNaN(dt.getTime())) {
            const birthdateCondition = {
                $or: [
                    { birthDate: { $lte: dt.toISOString().split('T')[0] } },
                    { birthDate: null },
                    { birthDate: { $exists: false } }
                ]
            };
            // Safely combine with existing $or (ownership filter) using $and
            if (query.$or) {
                query.$and = (query.$and || []).concat([{ $or: query.$or }, birthdateCondition]);
                delete query.$or;
            } else if (query.$and) {
                query.$and.push(birthdateCondition);
            } else {
                query.$or = birthdateCondition.$or;
            }
        }
    }

    // Sort by birth date descending (most recent first)
    // slim=true: return only the fields needed to render list cards cuts payload by ~85%
    // Safety cap: only apply the 2000-doc limit for full (non-slim) calls to avoid OOM
    const slimFields = filters.slim === 'true' || filters.slim === true
        ? 'id_public creatorId creatorId_public originalCreatorId name prefix suffix species gender birthDate ' +
          'imageUrl photoUrl status isOwned isPregnant isNursing isInMating isPlannedMating isQuarantine isInTreatment isStub archived ' +
          'soldStatus isDisplay sireId_public damId_public tags ' +
          'breederId_public manualBreederName viewOnlyForUsers hiddenForUsers breederAssignedId enclosureId ' +
          'medicalConditions medications healthStatus healthStatusOverride ' +
          'quarantineDetails quarantineHistory ' +
          'color coat earset markings eyeColor size carrierTraits geneticCode lifeStage ' +
          'ringId eartagNumber ' +
          // Feeding & Care management view (Feeding, Scheduled Care, Grooming & Special Care, Training clusters)
          'lastFedDate feedingIntervalHours dietType dietSupplies animalCareTasks ' +
          'groomingSchedule brushingSchedule bathingSchedule specializedCareSchedule specialCareSchedule ' +
          'nailCareSchedule beakHoofScaleSchedule skinEarCareSchedule dentalCareSchedule healthMonitoringSchedule ' +
          'exerciseSchedule crateTrainingSchedule litterTrainingSchedule leashTrainingSchedule freeFlightTrainingSchedule ' +
          'workingRoleTrainingSchedule behavioralIssueTrainingSchedule reactivityTrainingSchedule flightRiskTrainingSchedule'
        : null;
    const baseFind = Animal.find(query).sort({ birthDate: -1 });
    const cappedFind = slimFields ? baseFind : baseFind.limit(2000);
    const docs = await (slimFields ? cappedFind.select(slimFields) : cappedFind).lean();

    // Bulk-resolve owner display names for view-only animals (single DB call)
    const viewOnlycreatorIds = [...new Set(
        docs
            .filter(d => d.creatorId.toString() !== appUserId_backend.toString())
            .map(d => d.creatorId.toString())
    )];
    let manualownerNameMap = {}; // creatorId (string) -> display name
    let ownerAvatarMap = {}; // creatorId (string) -> profileImage URL
    let creatorIdPublicMap = {}; // creatorId (string) -> id_public
    if (viewOnlycreatorIds.length > 0) {
        const owners = await User.find({ _id: { $in: viewOnlycreatorIds } })
            .select('_id id_public personalName breederName showBreederName profileImage profileImageUrl')
            .lean();
        owners.forEach(u => {
            manualownerNameMap[u._id.toString()] = u.showBreederName && u.breederName
                ? u.breederName
                : u.personalName || 'Unknown';
            ownerAvatarMap[u._id.toString()] = u.profileImage || u.profileImageUrl || null;
            creatorIdPublicMap[u._id.toString()] = u.id_public || null;
        });
    }

    // Provide backward-compatible alias fields expected by the frontend
    // Also add isViewOnly flag and manualownerName to identify view-only animals
    return docs.map(d => ({
        ...d,
        isViewOnly: d.creatorId.toString() !== appUserId_backend.toString(),
        manualownerName: d.creatorId.toString() !== appUserId_backend.toString()
            ? (manualownerNameMap[d.creatorId.toString()] || 'Unknown')
            : null,
        ownerAvatar: d.creatorId.toString() !== appUserId_backend.toString()
            ? (ownerAvatarMap[d.creatorId.toString()] || null)
            : null,
        creatorIdPublic: d.creatorId.toString() !== appUserId_backend.toString()
            ? (creatorIdPublicMap[d.creatorId.toString()] || null)
            : null,
    }));
};

/**
 * AVK (Average Kinship) reference-population selection.
 *
 * Kept as its own small, isolated function (separate from the kinship math in
 * utils/inbreeding.js) specifically so the population definition can be revisited later
 * (e.g. widened to a breeding group, or to other users' public animals) without touching
 * the pedigree/kinship calculation itself.
 *
 * Initial population rule, per current spec: animals that
 *   - belong to `creatorId` (the animal-being-scored's current owner mirrors the same
 *     "currently owned" semantics as getUsersAnimals' `onlyOwned` branch, so transferred-away
 *     animals are naturally excluded since their creatorId has already moved to the new
 *     owner, and transferred-in animals are naturally included since creatorId is updated
 *     to the new owner on transfer acceptance)
 *   - are the same `species`
 *   - are currently owned (`isOwned: true`, not a stub)
 *   - are NOT archived
 *   - are still living (no `deceasedDate`)
 */
const buildAvkPopulationQuery = (creatorId, species) => ({
    creatorId,
    species,
    isOwned: true,
    isStub: { $ne: true },
    archived: { $ne: true },
    $or: [{ deceasedDate: null }, { deceasedDate: { $exists: false } }]
});

const getAvkReferencePopulation = async (creatorId, species) => {
    if (!creatorId || !species) return [];
    const animals = await Animal.find(buildAvkPopulationQuery(creatorId, species))
        .select('id_public')
        .lean();
    return animals.map(a => a.id_public);
};

/**
 * Helper to find an animal by internal ID and verify ownership.
 */
const getAnimalByIdAndUser = async (appUserId_backend, animalId_backend) => {
    const animal = await Animal.findOne({ _id: animalId_backend, creatorId: appUserId_backend }).lean();
    if (!animal) {
        throw new Error('Animal not found or does not belong to user.');
    }
    // Debug: Log appearance fields being returned
    console.log(`[getAnimalByIdAndUser] Returning animal ${animal.id_public} with appearance fields:`, {
        body: animal.body,
        markings: animal.markings,
        eyeColor: animal.eyeColor,
        weight: animal.weight,
        length: animal.length
    });
    // Backwards-compatible alias fields for older frontend keys
    animal.originalCreatorId = animal.originalCreatorId || null; // Ensure originalCreatorId is always present
    return animal;
};

/**
 * Updates a specific animal's record.
 */
const updateAnimal = async (appUserId_backend, animalId_backend, updates) => {
    // Fetch the original animal to check for changes
    const originalAnimal = await Animal.findOne({ _id: animalId_backend, creatorId: appUserId_backend }).lean();
    
    if (!originalAnimal) {
        throw new Error('Animal not found or user does not own this animal.');
    }

    // The edit form seeds formData by spreading the whole existing animal record, so the
    // payload can include immutable/protected fields (_id, __v, creatorId) that MongoDB
    // rejects with "would modify the immutable field '_id'" if left in the $set. Strip them.
    delete updates._id;
    delete updates.__v;
    delete updates.creatorId;
    
    // Track if birthdate or parents are being changed
    let shouldRemoveLitterLink = false;
    
    // Check if birthdate is being changed
    if (updates.birthDate !== undefined) {
        const originalDate = originalAnimal.birthDate ? new Date(originalAnimal.birthDate).getTime() : null;
        const newDate = updates.birthDate ? new Date(updates.birthDate).getTime() : null;
        if (originalDate !== newDate) {
            shouldRemoveLitterLink = true;
        }
    }
    
    // Normalize parent fields on update: accept string public IDs like "CTC222"
    const resolveParentPublicToBackend = async (pubVal) => {
        if (!pubVal) return null;
        const found = await Animal.findOne({ id_public: pubVal, creatorId: appUserId_backend }).select('_id id_public').lean();
        return found ? { backendId: found._id.toString(), id_public: found.id_public } : null;
    };

    try {
        // isDisplay is the single source of truth for public visibility no mapping needed.

        // Resolve sireId_public/damId_public updates (single canonical field name for parents)
        // trust `updates.sireId_public`/`updates.damId_public` whenever present.
        if (updates.sireId_public !== undefined) {
            if (!updates.sireId_public) {
                updates.sireId_public = null;
                if (originalAnimal.sireId_public !== null) {
                    shouldRemoveLitterLink = true;
                }
            } else {
                const resolved = await resolveParentPublicToBackend(updates.sireId_public);
                const resolvedId = resolved ? resolved.id_public : updates.sireId_public;
                updates.sireId_public = resolvedId;
                if (originalAnimal.sireId_public !== resolvedId) {
                    shouldRemoveLitterLink = true;
                }
            }
        }

        if (updates.damId_public !== undefined) {
            if (!updates.damId_public) {
                updates.damId_public = null;
                if (originalAnimal.damId_public !== null) {
                    shouldRemoveLitterLink = true;
                }
            } else {
                const resolvedM = await resolveParentPublicToBackend(updates.damId_public);
                const resolvedMId = resolvedM ? resolvedM.id_public : updates.damId_public;
                updates.damId_public = resolvedMId;
                if (originalAnimal.damId_public !== resolvedMId) {
                    shouldRemoveLitterLink = true;
                }
            }
        }

        // SYNC: When manualPedigree is updated, extract sire/dam CTC IDs and sync to sireId_public/damId_public
        // This ensures Pedigree entries automatically populate the canonical parent fields.
        // Runs unconditionally (taking precedence over the sireId_public/damId_public set above)
        // above) since manualPedigree.sire/dam.ctcId comes from the Pedigree tab's own CTC picker
        // the most specific and freshest source of intent when present.
        if (updates.manualPedigree && typeof updates.manualPedigree === 'object') {
            const mp = updates.manualPedigree;
            
            // Extract sire CTC ID from manualPedigree.sire
            if (mp.sire && mp.sire.ctcId) {
                const sireId = mp.sire.ctcId;
                if (originalAnimal.sireId_public !== sireId) {
                    shouldRemoveLitterLink = true;
                }
                updates.sireId_public = sireId;
                console.log(`[updateAnimal] Synced sire from manualPedigree: ${sireId}`);
            }
            
            // Extract dam CTC ID from manualPedigree.dam
            if (mp.dam && mp.dam.ctcId) {
                const damId = mp.dam.ctcId;
                if (originalAnimal.damId_public !== damId) {
                    shouldRemoveLitterLink = true;
                }
                updates.damId_public = damId;
                console.log(`[updateAnimal] Synced dam from manualPedigree: ${damId}`);
            }
        }

        // If birthdate or parents changed, remove litter link
        if (shouldRemoveLitterLink && originalAnimal.litterId) {
            updates.litterId = null;
            console.log(`[updateAnimal] Removing litter link for animal ${originalAnimal.id_public} due to birthdate/parent change`);
        }

        // Ensure imageUrl propagates to photoUrl if provided
        if (updates.imageUrl && !updates.photoUrl) updates.photoUrl = updates.imageUrl;
        
        // If parents are being updated, invalidate the COI so it recalculates
        if (updates.sireId_public !== undefined || updates.damId_public !== undefined) {
            updates.inbreedingCoefficient = null;
        }
    } catch (err) {
        console.warn('Parent normalization failed in updateAnimal:', err && err.message ? err.message : err);
    }

    enforceCleanAnimalText(updates);

    // If lifeStage is an empty string, set it to the default 'Unknown' to avoid validation error.
    if (updates.lifeStage === '') {
        updates.lifeStage = 'Unknown';
    }
    
    // Auto-calculate lifeStage from birthDate if not provided or unchanged by user
    if (updates.birthDate !== undefined && updates.birthDate !== null) {
        // birthDate changed - recalc lifeStage
        const calculatedStage = calculateLifeStageFromBirthDate(updates.birthDate, updates.species || originalAnimal.species);
        if (updates.lifeStage === 'Unknown' || updates.lifeStage === '') {
            updates.lifeStage = calculatedStage;
        }
    } else if (typeof updates.lifeStage === 'undefined') {
        // lifeStage not in updates - check original
        if (originalAnimal.birthDate) {
            const calculatedStage = calculateLifeStageFromBirthDate(originalAnimal.birthDate, originalAnimal.species);
            if (originalAnimal.lifeStage === 'Unknown' || originalAnimal.lifeStage === '') {
                updates.lifeStage = calculatedStage;
            }
        }
    }

    // Use findOneAndUpdate to ensure ownership and get the updated document
    console.log('[updateAnimal] Updating with:', JSON.stringify({ 
        breederAssignedId: updates.breederAssignedId, 
        geneticCode: updates.geneticCode, 
        remarks: updates.remarks,
        vaccinations: Array.isArray(updates.vaccinations) ? `${updates.vaccinations.length} records` : 'not an array or null',
        dewormingRecords: Array.isArray(updates.dewormingRecords) ? `${updates.dewormingRecords.length} records` : 'not an array or null',
        parasiteControl: Array.isArray(updates.parasiteControl) ? `${updates.parasiteControl.length} records` : 'not an array or null',
        breedingRecords: updates.breedingRecords ? `${Array.isArray(updates.breedingRecords) ? updates.breedingRecords.length : 'invalid format'} record(s)` : 'none',
        isDisplay: updates.isDisplay,
        body: updates.body,
        markings: updates.markings,
        eyeColor: updates.eyeColor,
        weight: updates.weight,
        length: updates.length
    }));
    
    console.log('[updateAnimal] Full updates object keys:', Object.keys(updates));
    console.log('[updateAnimal] Body field specifically:', { 
        hasBody: 'body' in updates, 
        bodyValue: updates.body,
        bodyType: typeof updates.body 
    });
    
    // Debug breeding records specifically
    console.log('[updateAnimal] Breeding records debug:', {
        hasBreedingRecords: 'breedingRecords' in updates,
        breedingRecordsValue: updates.breedingRecords,
        breedingRecordsLength: Array.isArray(updates.breedingRecords) ? updates.breedingRecords.length : 'not array'
    });
    if (Array.isArray(updates.breedingRecords) && updates.breedingRecords.length > 0) {
        console.log('[updateAnimal] First breeding record mate data:', {
            mate: updates.breedingRecords[0].mate,
            mateAnimalId: updates.breedingRecords[0].mateAnimalId,
            id: updates.breedingRecords[0].id
        });
    }
    
    // Clean up invalid data before saving
    if (typeof updates.parasitePreventionSchedule === 'string' && updates.parasitePreventionSchedule === '') {
        updates.parasitePreventionSchedule = [];
    }

    // isInTreatment/healthStatus are derived from active medical records, not manually-set
    // recompute both on every save using the post-merge state so they never drift from the
    // actual data (healthStatusOverride, if set, is applied on top by the frontend when displaying).
    const mergedMedications = updates.medications !== undefined ? updates.medications : originalAnimal.medications;
    const mergedMedicalConditions = updates.medicalConditions !== undefined ? updates.medicalConditions : originalAnimal.medicalConditions;
    const mergedQuarantineDetails = updates.quarantineDetails !== undefined ? updates.quarantineDetails : originalAnimal.quarantineDetails;
    const mergedAllergies = updates.allergies !== undefined ? updates.allergies : originalAnimal.allergies;
    updates.isInTreatment = computeIsInTreatment({ medications: mergedMedications, medicalConditions: mergedMedicalConditions });
    updates.healthStatus = computeHealthStatus({
        quarantineDetails: mergedQuarantineDetails,
        medications: mergedMedications,
        medicalConditions: mergedMedicalConditions,
        allergies: mergedAllergies,
    });
    
    const updatedAnimal = await Animal.findOneAndUpdate(
        { _id: animalId_backend, creatorId: appUserId_backend },
        { $set: updates },
        { new: true, runValidators: true }
    );

    if (!updatedAnimal) {
        throw new Error('Animal not found or user does not own this animal.');
    }

    await notifyLinkageChanges(appUserId_backend, originalAnimal, updatedAnimal);
    
    console.log('[updateAnimal] MongoDB returned document with body:', updatedAnimal.body);
    
    // Debug breeding records that were saved
    console.log('[updateAnimal] 🔍 Breeding records SAVED to database:', {
        hasBreedingRecords: !!updatedAnimal.breedingRecords,
        breedingRecordsLength: Array.isArray(updatedAnimal.breedingRecords) ? updatedAnimal.breedingRecords.length : 'not array',
        breedingRecordsValue: updatedAnimal.breedingRecords
    });
    if (Array.isArray(updatedAnimal.breedingRecords) && updatedAnimal.breedingRecords.length > 0) {
        console.log('[updateAnimal] 🔍 First saved breeding record mate data:', {
            mate: updatedAnimal.breedingRecords[0].mate,
            mateAnimalId: updatedAnimal.breedingRecords[0].mateAnimalId,
            id: updatedAnimal.breedingRecords[0].id
        });
    }
    
    // Debug log the saved record
    console.log('[updateAnimal] ✅ Health records SAVED to database:', {
        vaccinationsLength: updatedAnimal.vaccinations ? updatedAnimal.vaccinations.length : 0,
        dewormingRecordsLength: updatedAnimal.dewormingRecords ? updatedAnimal.dewormingRecords.length : 0,
        parasiteControlLength: updatedAnimal.parasiteControl ? updatedAnimal.parasiteControl.length : 0,
        hasVaccinations: !!updatedAnimal.vaccinations,
        hasDewormingRecords: !!updatedAnimal.dewormingRecords,
        hasParasiteControl: !!updatedAnimal.parasiteControl
    });
    console.log('[updateAnimal] ✅ Appearance fields SAVED to database:', {
        body: updatedAnimal.body,
        markings: updatedAnimal.markings,
        eyeColor: updatedAnimal.eyeColor,
        weight: updatedAnimal.weight,
        length: updatedAnimal.length
    });

    // Keep the PublicAnimal mirror in sync with every field this route can touch.
    // (Shared with any other route that writes to Animal directly see resyncAnimalToPublic
    // in utils/syncPublicAnimals.js  so the field list can't drift out of sync in one place
    // but not another.)
    await resyncAnimalToPublic(updatedAnimal);

    // Auto-create/sync a Budget Tracker "sale" Transaction from the animal form's Sale Date +
    // Sale Price fields, so users don't have to log the same sale twice. The edit form always
    // echoes back every existing field on every save (see the parent-field comment above), so we
    // can't just check "updates.saleDate !== undefined"  that's true on nearly every save. Only
    // act when the actual stored sale values changed vs. the pre-update record.
    try {
        const saleDateChanged = new Date(originalAnimal.saleDate || 0).getTime() !== new Date(updatedAnimal.saleDate || 0).getTime();
        const salePriceChanged = (originalAnimal.salePrice ?? null) !== (updatedAnimal.salePrice ?? null);
        const buyerNameChanged = (originalAnimal.buyerName ?? null) !== (updatedAnimal.buyerName ?? null);
        const buyerContactChanged = (originalAnimal.buyerContact ?? null) !== (updatedAnimal.buyerContact ?? null);

        if (updatedAnimal.saleDate && updatedAnimal.salePrice != null &&
            (saleDateChanged || salePriceChanged || buyerNameChanged || buyerContactChanged)) {
            const { Transaction } = require('./models');
            const txFields = {
                type: 'sale',
                animalId: updatedAnimal.id_public,
                animalName: updatedAnimal.name,
                price: updatedAnimal.salePrice,
                date: updatedAnimal.saleDate,
                buyer: updatedAnimal.buyerName || null,
                notes: updatedAnimal.buyerContact ? `Buyer contact: ${updatedAnimal.buyerContact}` : null,
            };

            const linkedTx = updatedAnimal.saleTransactionId
                ? await Transaction.findOne({ _id: updatedAnimal.saleTransactionId, userId: appUserId_backend })
                : null;

            if (linkedTx) {
                Object.assign(linkedTx, txFields);
                await linkedTx.save();
            } else {
                const newTx = await Transaction.create({ userId: appUserId_backend, ...txFields });
                await Animal.updateOne({ _id: updatedAnimal._id }, { $set: { saleTransactionId: newTx._id } });
                updatedAnimal.saleTransactionId = newTx._id;
            }
        }
    } catch (saleTxErr) {
        console.warn('[updateAnimal] Failed to auto-sync Budget Tracker sale transaction:', saleTxErr && saleTxErr.message ? saleTxErr.message : saleTxErr);
    }

    // Same auto-create/sync behavior as the sale block above, mirrored for the Purchase &
    // Sale Records' purchase side (purchaseDate/purchasePrice/sellerName/sellerContact).
    try {
        const purchaseDateChanged = new Date(originalAnimal.purchaseDate || 0).getTime() !== new Date(updatedAnimal.purchaseDate || 0).getTime();
        const purchasePriceChanged = (originalAnimal.purchasePrice ?? null) !== (updatedAnimal.purchasePrice ?? null);
        const sellerNameChanged = (originalAnimal.sellerName ?? null) !== (updatedAnimal.sellerName ?? null);
        const sellerContactChanged = (originalAnimal.sellerContact ?? null) !== (updatedAnimal.sellerContact ?? null);

        if (updatedAnimal.purchaseDate && updatedAnimal.purchasePrice != null &&
            (purchaseDateChanged || purchasePriceChanged || sellerNameChanged || sellerContactChanged)) {
            const { Transaction } = require('./models');
            const txFields = {
                type: 'purchase',
                animalId: updatedAnimal.id_public,
                animalName: updatedAnimal.name,
                price: updatedAnimal.purchasePrice,
                date: updatedAnimal.purchaseDate,
                seller: updatedAnimal.sellerName || null,
                notes: updatedAnimal.sellerContact ? `Seller contact: ${updatedAnimal.sellerContact}` : null,
            };

            const linkedTx = updatedAnimal.purchaseTransactionId
                ? await Transaction.findOne({ _id: updatedAnimal.purchaseTransactionId, userId: appUserId_backend })
                : null;

            if (linkedTx) {
                Object.assign(linkedTx, txFields);
                await linkedTx.save();
            } else {
                const newTx = await Transaction.create({ userId: appUserId_backend, ...txFields });
                await Animal.updateOne({ _id: updatedAnimal._id }, { $set: { purchaseTransactionId: newTx._id } });
                updatedAnimal.purchaseTransactionId = newTx._id;
            }
        }
    } catch (purchaseTxErr) {
        console.warn('[updateAnimal] Failed to auto-sync Budget Tracker purchase transaction:', purchaseTxErr && purchaseTxErr.message ? purchaseTxErr.message : purchaseTxErr);
    }

    // If the animal's gender changed and it belongs to a litter, re-derive the
    // litter's gender counts from all linked offspring so both directions of the
    // change (increment new gender, decrement old gender) are captured at once.
    if (updates.gender !== undefined && updates.gender !== originalAnimal.gender && originalAnimal.litterId) {
        try {
            const litter = await Litter.findById(originalAnimal.litterId).select('offspringIds_public maleCount femaleCount unknownCount').lean();
            if (litter && Array.isArray(litter.offspringIds_public) && litter.offspringIds_public.length > 0) {
                const offspringAnimals = await Animal.find(
                    { id_public: { $in: litter.offspringIds_public } },
                    { gender: 1 }
                ).lean();
                const newMaleCount    = offspringAnimals.filter(a => a.gender === 'Male').length;
                const newFemaleCount  = offspringAnimals.filter(a => a.gender === 'Female').length;
                const newUnknownCount = offspringAnimals.filter(a => a.gender !== 'Male' && a.gender !== 'Female').length;
                await Litter.findByIdAndUpdate(originalAnimal.litterId, {
                    $set: { maleCount: newMaleCount, femaleCount: newFemaleCount, unknownCount: newUnknownCount }
                });
                console.log(`[updateAnimal] Synced litter ${originalAnimal.litterId} gender counts: ${newMaleCount}M/${newFemaleCount}F/${newUnknownCount}U`);
            }
        } catch (litterSyncErr) {
            console.warn('[updateAnimal] Failed to sync litter gender counts:', litterSyncErr && litterSyncErr.message ? litterSyncErr.message : litterSyncErr);
        }
    }

    // Add backward-compatible alias fields before returning

    // Log whatever changed (core fields vs. care schedule) so the animal's Timeline tab
    // stays up to date. Each helper is a no-op if nothing relevant changed.
    // IMPORTANT: `updatedAnimal` above is a hydrated Mongoose document, and Mongoose auto-applies
    // schema defaults to any field missing from the raw DB doc during hydration  comparing it
    // directly against `originalAnimal` (fetched via .lean(), so it never gets defaults applied)
    // produces false-positive diffs for every untouched field. Re-fetch a lean copy here so both
    // sides of every diff reflect the animal's true stored state, guaranteeing only real changes get logged.
    const updatedAnimalForLog = await Animal.findById(updatedAnimal._id).lean();
    await logFieldEdits({
        userId: appUserId_backend,
        animalId: updatedAnimal._id,
        animalId_public: updatedAnimal.id_public,
        before: originalAnimal,
        after: updatedAnimalForLog,
    });
    await logCareUpdates({
        userId: appUserId_backend,
        animalId: updatedAnimal._id,
        animalId_public: updatedAnimal.id_public,
        before: originalAnimal,
        after: updatedAnimalForLog,
    });

    return updatedAnimal;
};

/**
 * Gets archived and sold/transferred animals for a user.
 */
const getArchivedAndSoldAnimals = async (appUserId_backend) => {
    // Archive list cards only need enough fields to render MgmtAnimalCard 
    // fetching full documents (breeding/health/growth history, etc.) for users
    // with thousands of archived animals made this endpoint extremely slow to transfer/render.
    const archiveSlimFields = 'id_public creatorId creatorId_public originalCreatorId name prefix suffix ' +
        'species gender birthDate imageUrl photoUrl status archived soldStatus manualownerName ' +
        'sireId_public damId_public viewOnlyForUsers hiddenForUsers ' +
        'color coat markings';

    // 1. Fetch archived animals owned by the user
    const archived = await Animal.find({
        creatorId: appUserId_backend,
        archived: true
    }).select(archiveSlimFields).lean();

    // 2. Fetch sold/transferred animals (user has view-only access)
    // This logic is similar to the view-only part of getUsersAnimals
    const soldTransferred = await Animal.find({
        viewOnlyForUsers: appUserId_backend,
        hiddenForUsers: { $ne: appUserId_backend } // Exclude those hidden by the user
    }).select(archiveSlimFields).lean();

    // Bulk-resolve the CURRENT owner's actual CTU-ID profile (PublicProfile, keyed by
    // userId_backend) for each transferred animal, so the recipient shown here always
    // matches what's shown on their public profile page (/user/:id_public). This has
    // nothing to do with the animal's own static manualownerName/manualBreederName
    // fields those are unrelated free-text fields, not the transfer recipient.
    const recipientIds = [...new Set(
        soldTransferred
            .filter(a => a.creatorId && a.creatorId.toString() !== appUserId_backend.toString())
            .map(a => a.creatorId.toString())
    )];
    let recipientNameMap = {};
    let recipientAvatarMap = {};
    let recipientIdPublicMap = {};
    if (recipientIds.length > 0) {
        const { PublicProfile } = require('./models');
        const recipients = await PublicProfile.find({ userId_backend: { $in: recipientIds } })
            .select('userId_backend id_public personalName showPersonalName breederName showBreederName profileImage')
            .lean();
        recipients.forEach(p => {
            const key = p.userId_backend.toString();
            // Same display-name precedence used everywhere else in the app (see
            // NotificationBar.jsx's getSenderDisplayName / MessagesView's getDisplayName).
            recipientNameMap[key] = (p.showBreederName && p.breederName)
                ? p.breederName
                : (p.showPersonalName && p.personalName)
                    ? p.personalName
                    : `User ${p.id_public}`;
            recipientAvatarMap[key] = p.profileImage || null;
            recipientIdPublicMap[key] = p.id_public || null;
        });
    }

    // Add backward-compatible alias fields before returning
    const addAliases = (animal, isViewOnly = false) => ({
        ...animal,
        isViewOnly,
    });

    const addRecipientInfo = (animal) => {
        const creatorIdStr = animal.creatorId ? animal.creatorId.toString() : null;
        return {
            ...animal,
            // Recipient's resolved PublicProfile name only never fall back to the
            // animal's own manualownerName/manualBreederName fields, which are unrelated
            // free-text fields, not the transfer recipient. Leave empty if unresolved.
            manualownerName: creatorIdStr ? (recipientNameMap[creatorIdStr] || null) : null,
            ownerAvatar: creatorIdStr ? (recipientAvatarMap[creatorIdStr] || null) : null,
            creatorIdPublic: creatorIdStr ? (recipientIdPublicMap[creatorIdStr] || null) : null,
        };
    };

    return {
        archived: archived.map(a => addAliases(a)),
        soldTransferred: soldTransferred.map(a => addRecipientInfo(addAliases(a, true)))
    };
};

/**
 * Toggles an animal's public visibility and updates the PublicAnimal collection.
 * @param {string} appUserId_backend - The user's internal ID.
 * @param {string} animalId_backend - The animal's internal ID.
 * @param {object} toggleData - { makePublic: boolean }
 */
const toggleAnimalPublic = async (appUserId_backend, animalId_backend, toggleData) => {
    const animal = await getAnimalByIdAndUser(appUserId_backend, animalId_backend);
    
    // 1. Update the private animal's public status
    animal.isDisplay = toggleData.makePublic;
    await animal.save();

    // 2. Manage the PublicAnimal collection record
    if (toggleData.makePublic) {
        // Create or update the public record
        const publicAnimalData = {
            creatorId_public: animal.creatorId_public,
            id_public: animal.id_public,
            species: animal.species,
            prefix: animal.prefix,
            suffix: animal.suffix,
            name: animal.name,
            gender: animal.gender,
            birthDate: animal.birthDate,
            deceasedDate: animal.deceasedDate || null,
            manualownerName: animal.manualownerName || null,
            color: animal.color,
            coat: animal.coat,
            markings: animal.markings || null,
            // Copy image URLs into the public record as well
            imageUrl: animal.imageUrl || null,
            photoUrl: animal.photoUrl || null,
            // Include sire/dam public ids for pedigree tracing
            sireId_public: animal.sireId_public || null,
            damId_public: animal.damId_public || null,
            // Include status fields for offspring display
            isOwned: animal.isOwned || false,
            isPregnant: animal.isPregnant || false,
            isNursing: animal.isNursing || false,
            status: animal.status || null,
            breederId_public: animal.breederId_public || null,
            manualBreederName: animal.manualBreederName || null,
            origin: animal.origin || null,
            // Always include genetic code and remarks
            remarks: animal.remarks || '',
            geneticCode: animal.geneticCode || null,
            
            // --- NEW: PROMOTED TO PUBLIC ---
            // Health Records
            vaccinations: animal.vaccinations || [],
            medications: animal.medications || [],
            medicalConditions: animal.medicalConditions || [],
            allergies: animal.allergies || [],
            labResults: animal.labResults || [],
            vetVisits: animal.vetVisits || [],
            parasiteControl: animal.parasiteControl || [],
            dewormingRecords: animal.dewormingRecords || [],
            healthClearances: animal.healthClearances || [],
            parasitePreventionSchedule: animal.parasitePreventionSchedule || [],
            spayNeuterDate: animal.spayNeuterDate || null,
            isNeutered: animal.isNeutered || false,
            heartwormStatus: animal.heartwormStatus || null,
            hipElbowScores: animal.hipElbowScores || null,
            geneticTestResults: animal.geneticTestResults || null,
            eyeClearance: animal.eyeClearance || null,
            cardiacClearance: animal.cardiacClearance || null,
            
            // Behavior & Safety
            aggressionLevel: animal.aggressionLevel || 3,
            aggressionTriggers: animal.aggressionTriggers || null,
            fearAnxietyLevel: animal.fearAnxietyLevel || 3,
            preyDriveLevel: animal.preyDriveLevel || 'Unknown',
            biteHistory: animal.biteHistory || null,
            foodAggressionLevel: animal.foodAggressionLevel || 'None',
            reactivityNotes: animal.reactivityNotes || null,
            
            // Training
            trainingLevel: animal.trainingLevel || null,
            trainingDisciplines: animal.trainingDisciplines || null,
            certifications: animal.certifications || null,
            workingRole: animal.workingRole || null,
            
            // Reproduction & Breeding
            breedingRole: animal.breedingRole || null,
            lastMatingDate: animal.lastMatingDate || null,
            successfulMatings: animal.successfulMatings || null,
            lastPregnancyDate: animal.lastPregnancyDate || null,
            offspringCount: animal.offspringCount || null,
            fertilityStatus: animal.fertilityStatus || 'Unknown',
            fertilityNotes: animal.fertilityNotes || null,
            breedingRecords: animal.breedingRecords || [],
            artificialInseminationUsed: animal.artificialInseminationUsed || null,
            reproductiveClearances: animal.reproductiveClearances || null,
            litterCount: animal.litterCount || null,
            litterSizeBorn: animal.litterSizeBorn || null,
            litterSizeWeaned: animal.litterSizeWeaned || null,
            stillbornCount: animal.stillbornCount || null,
            
            // Care & Husbandry
            housingType: animal.housingType || null,
            bedding: animal.bedding || null,
            temperatureRange: animal.temperatureRange || null,
            humidity: animal.humidity || null,
            lighting: animal.lighting || null,
            exerciseRequirements: animal.exerciseRequirements || null,
            dailyExerciseMinutes: animal.dailyExerciseMinutes || null,
            groomingNeeds: animal.groomingNeeds || null,
            sheddingLevel: animal.sheddingLevel || null,
            crateTrained: animal.crateTrained || null,
            litterTrained: animal.litterTrained || null,
            leashTrained: animal.leashTrained || null,
            
            // Show & Awards
            shows: animal.shows || [],
            workingTitles: animal.workingTitles || null,
            
            // Legal & Restrictions
            breedingRestrictions: animal.breedingRestrictions || null,
            exportRestrictions: animal.exportRestrictions || null,
            breederBuybackClause: animal.breederBuybackClause || null,
            
            // Marketplace Listing (PUBLIC when animal is displayed)
            isForSale: animal.isForSale || false,
            salePlacementType: animal.salePlacementType || null,
            availableForBreeding: animal.availableForBreeding || false,
            salePriceAmount: animal.salePriceAmount || null,
            salePriceCurrency: animal.salePriceCurrency || 'USD',
            studFeeAmount: animal.studFeeAmount || null,
            studFeeCurrency: animal.studFeeCurrency || 'USD',
            
            // List 3: Collaboration Features (PUBLIC)
            publicRemarks: animal.publicRemarks || null,
            tags: animal.tags || [],
            originalCreatorId_public: animal.originalCreatorId_public || null,
            originalBreederName: animal.originalBreederName || null,
            
            // Sync display settings
            isDisplay: animal.isDisplay || false,
        };

        // Use upsert to create or replace the record
        await PublicAnimal.findOneAndUpdate(
            { id_public: animal.id_public },
            { $set: publicAnimalData },
            { upsert: true, new: true, runValidators: true }
        );
    } else {
        // If making private, delete the public record
        await PublicAnimal.deleteOne({ id_public: animal.id_public });
    }

    return animal; // Return the updated private record
};


// --- LITTER SERVICE FUNCTIONS ---

/**
 * Registers a new litter and links it to the owner.
 */
const addLitter = async (appUserId_backend, litterData) => {
    // Validate that both parents exist and are the same species
    if (litterData.sireId_public && litterData.damId_public) {
        const sire = await Animal.findOne({ id_public: litterData.sireId_public });
        const dam = await Animal.findOne({ id_public: litterData.damId_public });
        
        if (sire && dam && sire.species !== dam.species) {
            throw new Error('Parents must be the same species');
        }
    }

    // Duplicate detection: warn instead of silently creating a second Litter document for a
    // pairing/date that's already tracked same-user re-submits are almost always accidental,
    // and cross-user pairs should "adopt" the existing record (see adoptLitter) rather than fork it.
    // Skipped once the caller has explicitly confirmed ("create anyway").
    if (!litterData.confirmDuplicate && litterData.sireId_public && litterData.damId_public) {
        const dateRange = (d) => {
            const start = new Date(d); start.setHours(0, 0, 0, 0);
            const end = new Date(d); end.setHours(23, 59, 59, 999);
            return { $gte: start, $lte: end };
        };
        const { sireId_public, damId_public } = litterData;
        let existing = null;
        if (litterData.birthDate) {
            existing = await Litter.findOne({ sireId_public, damId_public, birthDate: dateRange(litterData.birthDate) })
                .select('litter_id_public creatorId birthDate matingDate').lean();
        }
        if (!existing && litterData.matingDate) {
            existing = await Litter.findOne({ sireId_public, damId_public, matingDate: dateRange(litterData.matingDate) })
                .select('litter_id_public creatorId birthDate matingDate').lean();
        }
        if (existing) {
            const isOwnRecord = !!(existing.creatorId && existing.creatorId.toString() === appUserId_backend.toString());
            const creator = isOwnRecord ? null : await User.findById(existing.creatorId).select('personalName breederName').lean();
            const err = new Error('A litter for this pairing already exists around this date.');
            err.code = 'DUPLICATE_LITTER';
            err.duplicate = {
                litterId_backend: existing._id,
                litter_id_public: existing.litter_id_public,
                birthDate: existing.birthDate,
                matingDate: existing.matingDate,
                isOwnRecord,
                creatorName: creator ? (creator.breederName || creator.personalName) : null,
            };
            throw err;
        }
    }

    // Auto-assign CTL-ID if not already provided
    const litter_id_public = litterData.litter_id_public || await getNextSequence('litterId');

    const { confirmDuplicate, assistanceRequired, ...cleanLitterData } = litterData;

    // Normalize assistanceRequired: convert empty string to null for Boolean field
    // The frontend Select has options 'yes'/'no' and placeholder 'Not recorded',
    // which can result in an empty string that Mongoose cannot cast to Boolean
    const normalizedAssistanceRequired = assistanceRequired === '' ? null : assistanceRequired;

    const newLitter = new Litter({
        creatorId: appUserId_backend,
        litter_id_public,
        assistanceRequired: normalizedAssistanceRequired,
        ...cleanLitterData,
    });
    await newLitter.save();

    // Link the litter to the user's profile
    await User.findByIdAndUpdate(appUserId_backend, { $push: { ownedLitters: newLitter._id } });

    return newLitter;
};

/**
 * Links an existing litter (created by another user for the same pairing) into this user's
 * own Litter Management, instead of them creating a duplicate record. Grants full edit rights
 * alongside the original creator; does not grant delete rights.
 */
const adoptLitter = async (appUserId_backend, litterId_backend) => {
    const litter = await Litter.findById(litterId_backend);
    if (!litter) throw new Error('Litter not found.');

    const uid = appUserId_backend.toString();
    if (litter.creatorId.toString() !== uid && !litter.linkedOwners.some(id => id.toString() === uid)) {
        litter.linkedOwners.push(appUserId_backend);
        await litter.save();
    }

    await User.findByIdAndUpdate(appUserId_backend, { $addToSet: { ownedLitters: litter._id } });

    return litter;
};

/**
 * Gets a list of litters owned by the logged-in user.
 */
const getUsersLitters = async (appUserId_backend) => {
    // Sort: planned matings (no birthDate) first, then by birthDate descending
    // Includes litters adopted from another user's pairing (linkedOwners), not just ones created here.
    const litters = await Litter.find({ $or: [{ creatorId: appUserId_backend }, { linkedOwners: appUserId_backend }] }).sort({ isPlanned: -1, birthDate: -1 }).lean();
    
    if (!litters.length) return [];

    // Collect all unique parent IDs in one pass avoids N×6 parallel queries
    const parentIdSet = new Set();
    litters.forEach(l => {
        if (l.sireId_public) parentIdSet.add(l.sireId_public);
        if (l.damId_public) parentIdSet.add(l.damId_public);
    });
    const parentIds = [...parentIdSet];

    // Two bulk queries: owned animals first, then any Animal, then PublicAnimal
    const SELECT = 'id_public name prefix suffix gender imageUrl photoUrl species creatorId';
    const [ownedAnimals, anyAnimals, publicAnimals] = await Promise.all([
        Animal.find({ id_public: { $in: parentIds }, creatorId: appUserId_backend }).select(SELECT).lean(),
        Animal.find({ id_public: { $in: parentIds } }).select(SELECT).lean(),
        PublicAnimal.find({ id_public: { $in: parentIds } }).select(SELECT).lean(),
    ]);

    // Build lookup maps owned preferred → any Animal → PublicAnimal
    const ownedMap = new Map(ownedAnimals.map(a => [a.id_public, a]));
    const anyMap = new Map(anyAnimals.map(a => [a.id_public, a]));
    const publicMap = new Map(publicAnimals.map(a => [a.id_public, a]));

    const getParent = (id_public) => {
        if (!id_public) return null;
        if (ownedMap.has(id_public)) return ownedMap.get(id_public);
        if (anyMap.has(id_public)) {
            const a = { ...anyMap.get(id_public) };
            // Flag as transferred if not owned by this user
            if (a.creatorId && a.creatorId.toString() !== appUserId_backend.toString()) {
                a.isTransferred = true;
            }
            return a;
        }
        return publicMap.get(id_public) || null;
    };

    // Species nursing window per litter (Species.maxNursingDays, default 90) so clients can
    // apply the same safety-net cutoff as the backend reminders without needing the dam
    // record (archived/deceased dams are often missing from client animal lists).
    const { buildNursingCutoffMap } = require('../utils/reproStatusSync');
    const nursingCutoffByLitter = await buildNursingCutoffMap(litters);

    return litters.map(litter => ({
        ...litter,
        nursingCutoffDays: nursingCutoffByLitter.get(String(litter._id)),
        sire: getParent(litter.sireId_public),
        dam:  getParent(litter.damId_public),
    }));
};

/**
 * Returns ALL litters referencing this animal as sire or dam, regardless of who created
 * the litter this lets an animal's owner see planned matings/litters that other users
 * registered using their animal, not just litters they created themselves.
 * The other parent is always resolved to safe display fields, even if privately owned.
 */
const getLittersForAnimal = async (animalId_public) => {
    const litters = await Litter.find({
        $or: [{ sireId_public: animalId_public }, { damId_public: animalId_public }]
    }).sort({ isPlanned: -1, birthDate: -1 }).lean();

    if (!litters.length) return [];

    const parentIdSet = new Set();
    litters.forEach(l => {
        if (l.sireId_public) parentIdSet.add(l.sireId_public);
        if (l.damId_public) parentIdSet.add(l.damId_public);
    });
    const parentIds = [...parentIdSet];

    const SELECT = 'id_public name prefix suffix gender imageUrl photoUrl species creatorId';
    const [anyAnimals, publicAnimals] = await Promise.all([
        Animal.find({ id_public: { $in: parentIds } }).select(SELECT).lean(),
        PublicAnimal.find({ id_public: { $in: parentIds } }).select(SELECT).lean(),
    ]);
    const anyMap = new Map(anyAnimals.map(a => [a.id_public, a]));
    const publicMap = new Map(publicAnimals.map(a => [a.id_public, a]));
    const getParent = (id_public) => (id_public && (anyMap.get(id_public) || publicMap.get(id_public))) || null;

    return litters.map(litter => ({
        ...litter,
        sire: getParent(litter.sireId_public),
        dam: getParent(litter.damId_public),
    }));
};

/**
 * Updates a specific litter's record.
 */
const updateLitter = async (appUserId_backend, litterId_backend, updates) => {
    // Ensure null values are preserved (don't convert to undefined)
    const sanitizedUpdates = { ...updates };
    
    // Explicitly handle maleCount and femaleCount to preserve null values
    if ('maleCount' in updates) {
        sanitizedUpdates.maleCount = updates.maleCount === '' ? null : updates.maleCount;
    }
    if ('femaleCount' in updates) {
        sanitizedUpdates.femaleCount = updates.femaleCount === '' ? null : updates.femaleCount;
    }
    
    // Normalize assistanceRequired: convert empty string to null for Boolean field
    if ('assistanceRequired' in updates) {
        sanitizedUpdates.assistanceRequired = updates.assistanceRequired === '' ? null : updates.assistanceRequired;
    }

    // Auto-clear isPlanned when a birth date is recorded
    if (updates.birthDate) {
        sanitizedUpdates.isPlanned = false;
    }

    // Clearing a planned mating is not a "mated" action. If the caller explicitly
    // sends `isPlanned: false` without supplying a `matingDate`, drop the mating
    // fields too, otherwise the pruned plan is re-derived as `isInMating`
    // ("mated") for both parents by reproStatusSync.
    if (updates && updates.isPlanned === false) {
        const matingDateExplicitlySet = Object.prototype.hasOwnProperty.call(updates, 'matingDate') &&
            updates.matingDate !== '' &&
            updates.matingDate !== null &&
            updates.matingDate !== undefined;
        if (!matingDateExplicitlySet) {
            sanitizedUpdates.matingDate = null;
            sanitizedUpdates.pairingDate = null;
            sanitizedUpdates.expectedDueDate = null;
        }
    }

    const updatedLitter = await Litter.findOneAndUpdate(
        { _id: litterId_backend, $or: [{ creatorId: appUserId_backend }, { linkedOwners: appUserId_backend }] },
        { $set: sanitizedUpdates },
        { new: true, runValidators: true }
    );

    if (!updatedLitter) {
        throw new Error('Litter not found or user does not own this litter.');
    }

    return updatedLitter;
};


// --- PEDIGREE SERVICE FUNCTIONS ---

/**
 * Optimized breadth-first pedigree fetch using batch loading.
 * Replaces recursive approach to reduce N+1 queries: 31 queries → 5 batch queries for 4 generations.
 * 
 * Strategy: Fetch all animals at each generation level in parallel using $in queries,
 * then construct the pedigree tree from the results.
 */
const fetchPedigreeByBatch = async (rootId_public, maxDepth) => {
    const animalsByLevel = {};
    let currentLevelIds = [rootId_public];
    
    // Breadth-first: Fetch all animals at each level in parallel
    for (let level = 0; level < maxDepth && currentLevelIds.length > 0; level++) {
        const animals = await PublicAnimal.find(
            { id_public: { $in: currentLevelIds } },
            { id_public: 1, sireId_public: 1, damId_public: 1, creatorId_public: 1, 
              name: 1, prefix: 1, suffix: 1, species: 1, gender: 1, 
              birthDate: 1, deceasedDate: 1, color: 1 }
        ).lean();

        animalsByLevel[level] = new Map(animals.map(a => [a.id_public, a]));

        // Collect all parent IDs for the next level
        const nextLevelIds = new Set();
        for (const animal of animals) {
            if (animal.sireId_public) nextLevelIds.add(animal.sireId_public);
            if (animal.damId_public) nextLevelIds.add(animal.damId_public);
        }
        currentLevelIds = Array.from(nextLevelIds);
    }

    // Recursive helper to build the tree from fetched data
    const buildTreeNode = (id_public, level) => {
        if (!id_public || level >= maxDepth) return null;

        const animal = animalsByLevel[level]?.get(id_public);

        if (!animal) {
            // Ancestor not found (either never registered or never made public)
            return {
                id_public,
                isPlaceholder: true,
                generation: level,
            };
        }

        return {
            id_public: animal.id_public,
            creatorId_public: animal.creatorId_public,
            species: animal.species,
            prefix: animal.prefix,
            suffix: animal.suffix,
            name: `${animal.prefix ? animal.prefix + ' ' : ''}${animal.name}${animal.suffix ? ' ' + animal.suffix : ''}`,
            gender: animal.gender,
            birthDate: animal.birthDate,
            deceasedDate: animal.deceasedDate,
            color: animal.color,
            generation: level,
            sire: buildTreeNode(animal.sireId_public, level + 1),
            dam: buildTreeNode(animal.damId_public, level + 1),
        };
    };

    return buildTreeNode(rootId_public, 0);
};


/**
 * Generates a full pedigree chart for a given animal up to 4 generations (5 levels).
 * Uses optimized batch loading instead of recursive queries (31→5 query reduction).
 */
const generatePedigree = async (appUserId_backend, animalId_backend, generations = 4) => {
    const maxDepth = Math.min(generations, 4) + 1; // 4 generations is 5 levels (P + 4 ancestors)
    
    // 1. Get the starting animal to find its public ID
    // We must ensure the user owns the root animal first using the private collection
    const rootAnimal = await getAnimalByIdAndUser(appUserId_backend, animalId_backend);
    
    // 2. Fetch the pedigree tree using optimized batch loading
    const pedigreeTree = await fetchPedigreeByBatch(rootAnimal.id_public, maxDepth);

    return pedigreeTree;
};


// --- PUBLIC FUNCTIONS ---

/**
 * Retrieves a public profile for display.
 */
const getPublicProfile = async (id_public) => { 
    const profile = await PublicProfile.findOne({ id_public }).lean();
    if (!profile) {
        throw new Error(`Public profile with ID ${id_public} not found.`);
    }
    return profile;
};

/**
 * Retrieves all publicly shared animals owned by a user.
 * Only returns animals actually owned by the user (not borrowed/bred to).
 */
const getPublicAnimalsByOwner = async (creatorId_public) => { 
    // Show owned animals, plus any marked for sale or stud regardless of isOwned status
    return PublicAnimal.find({
        creatorId_public,
        $or: [{ isOwned: true }, { isForSale: true }, { availableForBreeding: true }]
    }).sort({ birthDate: -1 }).lean();
};


/**
 * Deletes an animal owned by the user and cleans up related records.
 */
const deleteAnimal = async (appUserId_backend, animalId_backend) => {
    // Verify ownership and existence
    const animal = await Animal.findOne({ _id: animalId_backend, creatorId: appUserId_backend });
    if (!animal) {
        throw new Error('Animal not found or does not own this animal.');
    }

    // Block deletion while a transfer is pending otherwise the recipient is left with a
    // notification/transfer record pointing at an animal that no longer exists.
    if (animal.pendingTransferId) {
        throw new Error('This animal has a pending transfer request. Withdraw it before deleting.');
    }

    // Check if this is a transferred animal (has originalCreatorId and it's not the current owner)
    if (animal.originalCreatorId && animal.originalCreatorId.toString() !== appUserId_backend.toString()) {
        console.log(`[deleteAnimal] Reverting transferred animal ${animal.id_public} back to original owner`);
        
        // Revert ownership back to original owner
        const originalOwner = await User.findById(animal.originalCreatorId).select('id_public');
        
        if (originalOwner) {
            const originalCreatorId = animal.originalCreatorId; // Store before clearing
            
            // Update animal ownership
            animal.creatorId = originalCreatorId;
            animal.creatorId_public = originalOwner.id_public;
            animal.soldStatus = null; // Clear sold status
            animal.originalCreatorId = null; // Clear original owner reference
            
            // Remove original owner from viewOnlyForUsers (they own it now, not view-only)
            // AND remove current owner (buyer returning the animal) - they should NOT have view-only access after returning
            animal.viewOnlyForUsers = animal.viewOnlyForUsers.filter(
                userId => userId.toString() !== originalCreatorId.toString() && userId.toString() !== appUserId_backend.toString()
            );
            
            await animal.save();
            
            // Update PublicAnimal if this animal is public
            if (animal.isDisplay) {
                await PublicAnimal.updateOne(
                    { id_public: animal.id_public },
                    { 
                        $set: { 
                            creatorId_public: animal.creatorId_public,
                            status: animal.status
                        } 
                    }
                );
            }
            
            // Update user ownedAnimals arrays
            await User.findByIdAndUpdate(appUserId_backend, {
                $pull: { ownedAnimals: animal._id }
            });
            
            await User.findByIdAndUpdate(originalCreatorId, {
                $addToSet: { ownedAnimals: animal._id }
            });
            
            // Create notification for original owner
            const { Notification, PublicProfile } = require('./models');
            const originalOwnerProfile = await PublicProfile.findOne({ userId_backend: originalCreatorId });
            await Notification.create({
                userId: originalCreatorId,
                userId_public: originalOwnerProfile?.id_public || '',
                type: 'animal_returned',
                animalId_public: animal.id_public,
                animalName: animal.name,
                animalImageUrl: animal.imageUrl || '',
                message: `Animal ${animal.name} (${animal.id_public}) has been returned to you.`,
                metadata: {
                    animalId: animal.id_public,
                    animalName: animal.name,
                    fromUserId: appUserId_backend
                }
            });
            
            console.log(`[deleteAnimal] Animal ${animal.id_public} reverted to original owner ${originalOwner.id_public}`);
            return { reverted: true, message: 'Animal returned to original owner.' };
        }
    }

    // Normal deletion for non-transferred animals
    // Remove the private animal record
    await Animal.deleteOne({ _id: animalId_backend });

    // Remove from the owner's ownedAnimals array
    await User.findByIdAndUpdate(appUserId_backend, { $pull: { ownedAnimals: animal._id } });

    // Prevent dangling sire/dam links on any offspring that referenced this animal.
    await Animal.updateMany({ sireId_public: animal.id_public }, { $set: { sireId_public: null } });
    await Animal.updateMany({ damId_public: animal.id_public }, { $set: { damId_public: null } });
    await Litter.updateMany({ sireId_public: animal.id_public }, { $set: { sireId_public: null } });
    await Litter.updateMany({ damId_public: animal.id_public }, { $set: { damId_public: null } });

    // If a public record exists for this animal, remove it
    try {
        await PublicAnimal.deleteOne({ id_public: animal.id_public });
    } catch (e) {
        // Non-fatal: log and continue
        console.warn('Failed to delete public animal record for id_public', animal.id_public, e && e.message ? e.message : e);
    }

    return { reverted: false, message: 'Animal deleted successfully.' };
};

/**
 * Recalls a transferred animal back to the original owner.
 */
const recallTransferredAnimal = async (appUserId_backend, animalId_public) => {
    const { Animal, User, PublicProfile, AnimalTransfer, Notification } = require('./models.js');

    // 1. Find the animal by its public ID.
    const animal = await Animal.findOne({ id_public: animalId_public });

    if (!animal) {
        throw new Error('Animal not found.');
    }

    // 2. Verify that the user making the request is the original owner.
    if (!animal.originalCreatorId || animal.originalCreatorId.toString() !== appUserId_backend.toString()) {
        throw new Error('Not authorized to recall this animal.');
    }

    // 3. Get necessary info for the transfer record and ownership update.
    const currentcreatorId = animal.creatorId;
    const originalCreatorId = animal.originalCreatorId;
    const originalOwner = await User.findById(originalCreatorId).lean();
    const currentOwnerPublicProfile = await PublicProfile.findOne({ userId_backend: currentcreatorId }).lean();

    if (!originalOwner) {
        throw new Error('Original owner profile not found.');
    }

    // 4. Create a new 'accepted' transfer record to log the recall event.
    const recallTransfer = new AnimalTransfer({
        animalId: animal._id,
        animalId_public: animal.id_public,
        fromUserId: currentcreatorId, // The user who is losing the animal
        toUserId: originalCreatorId,   // The original owner who is recalling it
        transferType: 'recall',
        status: 'accepted',
        notes: `Transfer recalled by original owner.`,
        acceptedAt: new Date(),
        completedAt: new Date(),
    });
    await recallTransfer.save();

    // 5. Update the animal's ownership and view-only status.
    animal.creatorId = originalCreatorId;
    animal.creatorId_public = originalOwner.id_public;
    animal.originalCreatorId = null; // Animal is now back with its original owner.
    animal.status = 'Pet'; // Reset status to a default.
    
    const currentcreatorIdStr = currentcreatorId.toString();
    const originalCreatorIdStr = originalCreatorId.toString();

    // Remove the original owner from the view-only list since they now have full ownership.
    animal.viewOnlyForUsers = animal.viewOnlyForUsers.filter(id => id.toString() !== originalCreatorIdStr);

    // 6. Add a keeper history entry for the recall.
    animal.keeperHistory.push({
        userId: originalCreatorId,
        userId_public: originalOwner.id_public,
        name: originalOwner.personalName || originalOwner.breederName || 'Unknown',
        country: originalOwner.country,
        date: new Date(),
    });
    
    await animal.save();

    // 7. Update PublicAnimal if this animal is public.
    if (animal.isDisplay) {
        await PublicAnimal.updateOne(
            { id_public: animal.id_public },
            { $set: { creatorId_public: animal.creatorId_public, status: animal.status } }
        );
    }

    // 8. Send a notification to the previous owner
    if (currentOwnerPublicProfile) {
        await Notification.create({
            userId: currentcreatorId,
            userId_public: currentOwnerPublicProfile.id_public,
            type: 'animal_recalled',
            animalId_public: animal.id_public,
            animalName: animal.name,
            animalPrefix: animal.prefix || '',
            animalImageUrl: animal.imageUrl || animal.photoUrl || '',
            requestedBy_id: originalCreatorId,
            requestedBy_public: originalOwner.id_public,
            requestedBy_name: originalOwner.personalName || originalOwner.breederName || 'The original owner',
            message: `${originalOwner.personalName || originalOwner.breederName} has recalled ${animal.name}. The animal has been returned to their collection.`,
        });
    }

    return { message: 'Animal successfully recalled.' };
};

/**
 * Hides a view-only animal from a user's list (soft delete for view-only animals)
 */
const hideViewOnlyAnimal = async (appUserId_backend, animalId_public) => {
    // Find the animal
    const animal = await Animal.findOne({ id_public: animalId_public });
    if (!animal) {
        throw new Error('Animal not found.');
    }

    // Check if user has view-only access
    const hasViewOnlyAccess = animal.viewOnlyForUsers.some(
        userId => userId.toString() === appUserId_backend.toString()
    );

    // Check if user is the owner (owners can't hide their own animals, only delete)
    const isOwner = animal.creatorId.toString() === appUserId_backend.toString();

    if (isOwner) {
        throw new Error('You cannot hide animals you own. Use delete instead.');
    }

    if (!hasViewOnlyAccess) {
        throw new Error('You do not have view-only access to this animal.');
    }

    // Add user to hiddenForUsers array
    if (!animal.hiddenForUsers.includes(appUserId_backend)) {
        animal.hiddenForUsers.push(appUserId_backend);
        await animal.save();
    }

    return { message: 'View-only animal hidden successfully.' };
};

/**
 * Restores a hidden view-only animal to a user's list
 */
const restoreViewOnlyAnimal = async (appUserId_backend, animalId_public) => {
    // Find the animal
    const animal = await Animal.findOne({ id_public: animalId_public });
    if (!animal) {
        throw new Error('Animal not found.');
    }

    // Check if user has view-only access
    const hasViewOnlyAccess = animal.viewOnlyForUsers.some(
        userId => userId.toString() === appUserId_backend.toString()
    );

    if (!hasViewOnlyAccess) {
        throw new Error('You do not have view-only access to this animal.');
    }

    // Remove user from hiddenForUsers array
    animal.hiddenForUsers = animal.hiddenForUsers.filter(
        userId => userId.toString() !== appUserId_backend.toString()
    );
    await animal.save();

    return { message: 'View-only animal restored successfully.' };
};

/**
 * Gets all hidden view-only animals for a user
 */
const getHiddenViewOnlyAnimals = async (appUserId_backend) => {
    const animals = await Animal.find({
        viewOnlyForUsers: appUserId_backend,
        hiddenForUsers: appUserId_backend
    }).sort({ birthDate: -1 }).lean();

    return animals.map(d => ({
        ...d,
        isViewOnly: true,
        isHidden: true,
    }));
};

/**
 * Request email verification - generates a 6-digit code and stores it with expiry
 * Does NOT create the account yet
 */
const requestEmailVerification = async (email, personalName, breederName, showBreederName, password) => {
    if (typeof personalName === 'string') {
        assertCleanText(personalName, 'personal name');
    }
    if (typeof breederName === 'string') {
        assertCleanText(breederName, 'breeder name');
    }
    const normalizedPersonalName = typeof personalName === 'string' ? personalName.trim() : personalName;
    const normalizedBreederName = typeof breederName === 'string' ? breederName.trim() : breederName;
    // Check if email is already registered
    const existingUser = await User.findOne({ email });
    if (existingUser && existingUser.emailVerified) {
        throw new Error('Email already registered and verified');
    }

    // Generate 6-digit verification code
    const verificationCode = Math.floor(100000 + Math.random() * 900000).toString();
    
    // Set expiry to 10 minutes from now
    const verificationCodeExpires = new Date(Date.now() + 10 * 60 * 1000);

    // Hash the password
    const salt = await bcrypt.genSalt(SALT_ROUNDS);
    const hashedPassword = await bcrypt.hash(password, salt);

    if (existingUser) {
        // Update existing unverified user
        existingUser.password = hashedPassword;
        existingUser.personalName = normalizedPersonalName;
        existingUser.breederName = normalizedBreederName || normalizedPersonalName;
        existingUser.showBreederName = showBreederName || false;
        existingUser.verificationCode = verificationCode;
        existingUser.verificationCodeExpires = verificationCodeExpires;
        await existingUser.save();
    } else {
        // Create new unverified user with temporary id_public to prevent E11000 duplicate key error
        // The id_public will be properly assigned during email verification
        const temporaryId = `TEMP_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
        const user = new User({
            email,
            password: hashedPassword,
            personalName: normalizedPersonalName,
            showPersonalName: true, // New users show their Personal Name by default (opt-out, not opt-in)
            breederName: normalizedBreederName || normalizedPersonalName,
            showBreederName: showBreederName || false,
            emailVerified: false,
            verificationCode,
            verificationCodeExpires,
            id_public: temporaryId
        });
        await user.save();
    }

    return { email, verificationCode };
};

/**
 * Verify email code and complete registration
 */
const verifyEmailAndRegister = async (email, code, userIP = null) => {
    // Check if IP is banned (if IP is provided)
    if (userIP) {
        const bannedUser = await User.findOne({ 
            bannedIP: userIP,
            banType: 'ip-ban'
        });
        if (bannedUser) {
            throw new Error('This IP address has been banned from creating accounts.');
        }
    }
    
    // Find user with email and select the verification code field
    const user = await User.findOne({ email })
        .select('+verificationCode +verificationCodeExpires');

    console.log('Verification lookup - Email:', email);
    console.log('User found:', !!user);
    if (user) {
        console.log('Stored code:', user.verificationCode, 'Length:', user.verificationCode?.length);
        console.log('Provided code:', code, 'Length:', code?.length);
        console.log('Codes match:', user.verificationCode === code);
        console.log('Code expiry:', user.verificationCodeExpires, 'Now:', new Date());
        console.log('Expired:', user.verificationCodeExpires < new Date());
        console.log('Already verified:', user.emailVerified);
    }

    if (!user) {
        throw new Error('Invalid verification code');
    }

    // Verify the code matches
    if (user.verificationCode !== code) {
        throw new Error('Invalid verification code');
    }



    // Check if code has expired
    if (user.verificationCodeExpires < new Date()) {
        throw new Error('Verification code has expired');
    }

    // Check if already verified
    if (user.emailVerified) {
        throw new Error('Email already verified');
    }

    enforceCleanFields(user, USER_TEXT_FIELDS);

    // Get next public ID
    const id_public = await getNextSequence('userId');

    // Update user with verification and public ID
    user.emailVerified = true;
    user.id_public = id_public;
    user.verificationCode = undefined;
    user.verificationCodeExpires = undefined;
    try {
        await user.save();
    } catch (error) {
        if (error.code === 11000 && error.keyPattern && error.keyPattern.id_public) {
            // Race condition: another request got this id_public, retry with new sequence
            const retryId = await getNextSequence('userId');
            user.id_public = retryId;
            await user.save();
        } else {
            throw error;
        }
    }

    // Create PublicProfile
    const publicProfile = new PublicProfile({
        userId_backend: user._id,
        id_public: user.id_public,
        personalName: user.personalName,
        showPersonalName: user.showPersonalName !== undefined ? user.showPersonalName : true,
        breederName: user.breederName,
        showBreederName: user.showBreederName,
        profileImage: user.profileImage,
        createdAt: user.creationDate || new Date(),
        monthlyDonationActive: user.monthlyDonationActive || false,
        lastDonationDate: user.lastDonationDate || null,
    });
    await publicProfile.save();

    // Generate JWT Token
    const payload = { user: { id: user.id } };
    const token = jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_LIFETIME });

    // Return token and user profile
    const userProfile = {
        id_public: user.id_public,
        email: user.email,
        recoveryEmail: user.recoveryEmail || null,
        recoveryEmailVerified: !!user.recoveryEmailVerified,
        personalName: user.personalName,
        showPersonalName: user.showPersonalName,
        breederName: user.breederName,
        showBreederName: user.showBreederName,
        websiteURL: user.websiteURL,
        showWebsiteURL: user.showWebsiteURL,
        socialMediaURL: user.socialMediaURL,
        showSocialMediaURL: user.showSocialMediaURL,
        showEmailPublic: user.showEmailPublic,
        profileImage: user.profileImage,
        creationDate: user.creationDate,
    };

    return { token, userProfile };
};

/**
 * Request password reset - generates token and stores it with expiry
 */
const normalizeEmail = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : value);

const requestPasswordReset = async (rawEmail) => {
    const email = normalizeEmail(rawEmail);
    const user = await User.findOne({ email });
    
    if (!user) {
        // Don't reveal if email exists or not for security
        throw new Error('If the email exists, a reset link has been sent');
    }

    // Unverified accounts are allowed through on purpose: the reset link goes to the
    // address itself, so completing the reset proves ownership (resetPassword then marks
    // the email verified). Blocking them stranded restored accounts with no way back in.

    // Generate secure reset token (32 bytes = 64 hex characters)
    const resetToken = crypto.randomBytes(32).toString('hex');
    
    // Hash the token before storing (same pattern as passwords)
    const salt = await bcrypt.genSalt(SALT_ROUNDS);
    const hashedToken = await bcrypt.hash(resetToken, salt);

    // Set expiry to 1 hour from now
    user.resetPasswordToken = hashedToken;
    user.resetPasswordExpires = new Date(Date.now() + 60 * 60 * 1000);
    await user.save();

    return { resetToken, email };
};

/**
 * Reset password with valid token
 */
const resetPassword = async (rawEmail, token, newPassword) => {
    const email = normalizeEmail(rawEmail);
    const user = await User.findOne({ 
        email,
        resetPasswordExpires: { $gt: new Date() }
    }).select('+resetPasswordToken +resetPasswordExpires');

    if (!user || !user.resetPasswordToken) {
        throw new Error('Invalid or expired reset token');
    }

    // Verify the token
    const isValidToken = await bcrypt.compare(token, user.resetPasswordToken);
    
    if (!isValidToken) {
        throw new Error('Invalid reset token');
    }

    // Hash new password
    const salt = await bcrypt.genSalt(SALT_ROUNDS);
    const hashedPassword = await bcrypt.hash(newPassword, salt);

    // Update password and clear reset token
    user.password = hashedPassword;
    user.resetPasswordToken = undefined;
    user.resetPasswordExpires = undefined;
    user.emailVerified = true; // they received the emailed token, so the address is theirs
    await user.save();

    return { message: 'Password reset successful' };
};

const requestRecoveryEmailVerification = async (userId, recoveryEmail, currentPassword) => {
    const normalizedEmail = typeof recoveryEmail === 'string' ? recoveryEmail.trim().toLowerCase() : '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
        throw new Error('Enter a valid recovery email address.');
    }
    if (!currentPassword) throw new Error('Current password is required.');

    const user = await User.findById(userId).select(
        '+password +recoveryEmailVerificationCode +recoveryEmailVerificationExpires +recoveryEmailVerificationAttempts'
    );
    if (!user) throw new Error('User not found.');
    if (normalizedEmail === user.email) throw new Error('Recovery email must be different from your sign-in email.');
    if (!await bcrypt.compare(currentPassword, user.password)) throw new Error('Current password is incorrect.');

    const code = crypto.randomInt(100000, 1000000).toString();
    user.pendingRecoveryEmail = normalizedEmail;
    user.recoveryEmailVerificationCode = await bcrypt.hash(code, SALT_ROUNDS);
    user.recoveryEmailVerificationExpires = new Date(Date.now() + 10 * 60 * 1000);
    user.recoveryEmailVerificationAttempts = 0;
    await user.save();

    return { recoveryEmail: normalizedEmail, code };
};

const verifyRecoveryEmail = async (userId, code) => {
    const user = await User.findById(userId).select(
        '+pendingRecoveryEmail +recoveryEmailVerificationCode +recoveryEmailVerificationExpires +recoveryEmailVerificationAttempts'
    );
    if (!user || !user.pendingRecoveryEmail || !user.recoveryEmailVerificationCode) {
        throw new Error('Request a recovery email verification code first.');
    }
    if (!user.recoveryEmailVerificationExpires || user.recoveryEmailVerificationExpires <= new Date()) {
        user.pendingRecoveryEmail = null;
        user.recoveryEmailVerificationCode = null;
        user.recoveryEmailVerificationExpires = null;
        user.recoveryEmailVerificationAttempts = 0;
        await user.save();
        throw new Error('Recovery email verification code has expired. Request a new code.');
    }
    if (user.recoveryEmailVerificationAttempts >= 5) {
        throw new Error('Too many incorrect codes. Request a new verification code.');
    }

    const valid = typeof code === 'string' && await bcrypt.compare(code, user.recoveryEmailVerificationCode);
    if (!valid) {
        user.recoveryEmailVerificationAttempts += 1;
        await user.save();
        throw new Error('Invalid recovery email verification code.');
    }

    user.recoveryEmail = user.pendingRecoveryEmail;
    user.recoveryEmailVerified = true;
    user.pendingRecoveryEmail = null;
    user.recoveryEmailVerificationCode = null;
    user.recoveryEmailVerificationExpires = null;
    user.recoveryEmailVerificationAttempts = 0;
    await user.save();
    return { recoveryEmail: user.recoveryEmail, recoveryEmailVerified: true };
};

const getLoginEmailsForRecoveryAddress = async (recoveryEmail) => {
    const normalizedEmail = typeof recoveryEmail === 'string' ? recoveryEmail.trim().toLowerCase() : '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) return [];
    const users = await User.find({
        recoveryEmail: normalizedEmail,
        recoveryEmailVerified: true,
    }).select('email').lean();
    return users.map(user => user.email);
};

// ---------------------------------------------------------------------------
// SALE-STATE CLEARING  (Mongoose-level enforcement + migration)
// ---------------------------------------------------------------------------
// An animal that is deceased, culled, or rehomed must no longer carry any
// "sale state". "Sale state" = soldStatus, saleDate/salePrice/buyer fields,
// saleTransactionId, isForSale, salePriceAmount, studFeeAmount, etc.
// Leaving these on a dead animal is exactly why deceased animals kept showing
// up in the marketplace.
//
// Enforcement (single source of truth, catches every write path):
//  - AnimalSchema.pre('save')        -> addAnimal / doc.save() paths.
//  - AnimalSchema.pre('updateOne')   -> direct updateOne updates (imports,
//                                      kintrak/zooeasy, admin) and mirrors the
//                                      cleared state back onto PublicAnimal.
//  - AnimalSchema.pre('findOneAndUpdate') -> the public AnimalForm PUT
//                                      (updateAnimal) path.
// The standalone + API migration endpoint clears existing data for already-
// deceased/culled/rehomed animals.

const DEATH_REHOME_STATUSES = new Set(['Deceased', 'Culled', 'Rehomed']);

const SALE_STATE_DEFAULTS = {
    soldStatus: null,
    saleDate: null,
    salePrice: null,
    saleRecordCurrency: null,
    buyerName: null,
    buyerContact: null,
    saleTransactionId: null,
    isForSale: false,
    salePlacementType: null,
    salePriceAmount: null,
    salePriceCurrency: 'USD',
    studFeeAmount: null,
    studFeeCurrency: 'USD',
};

const PUBLIC_SALE_STATE_DEFAULTS = {
    isForSale: false,
    salePlacementType: null,
    salePriceAmount: null,
    salePriceCurrency: 'USD',
    studFeeAmount: null,
    studFeeCurrency: 'USD',
};

function isDeceasedOrRehomed(animal) {
    if (!animal) return false;
    return Boolean(animal.deceasedDate) || DEATH_REHOME_STATUSES.has(animal.status);
}

function clearSaleStateForAnimal(animal) {
    if (!animal || !isDeceasedOrRehomed(animal)) return false;
    Object.assign(animal, SALE_STATE_DEFAULTS);
    return true;
}

function shouldClearSaleStateOnWrite(update) {
    if (!update || typeof update !== 'object') return false;
    const set = update.$set;
    if (set && typeof set === 'object') {
        if ((set.deceasedDate !== undefined && set.deceasedDate != null) ||
            DEATH_REHOME_STATUSES.has(set.status)) {
            return true;
        }
    }
    if (update.deceasedDate !== undefined && update.deceasedDate != null) return true;
    if (update.status && DEATH_REHOME_STATUSES.has(update.status)) return true;
    return false;
}

Animal.schema.pre('save', function (next) {
    if (isDeceasedOrRehomed(this)) {
        clearSaleStateForAnimal(this);
    }
    next();
});

Animal.schema.pre('updateOne', function (next) {
    const update = this.getUpdate && this.getUpdate() || {};
    if (shouldClearSaleStateOnWrite(update)) {
        const $set = update.$set || (update.$set = {});
        Object.assign($set, SALE_STATE_DEFAULTS);

        const filter = this.getFilter && this.getFilter() || {};
        const idPublic = filter && filter.id_public;
        if (idPublic) {
            PublicAnimal.updateOne(
                { id_public: idPublic },
                { $set: PUBLIC_SALE_STATE_DEFAULTS }
            ).catch((err) => console.error('[Animal sale-state middleware] Failed to sync PublicAnimal:', err));
        }
    }
    next();
});

Animal.schema.pre('findOneAndUpdate', function (next) {
    const update = this.getUpdate && this.getUpdate() || {};
    if (shouldClearSaleStateOnWrite(update)) {
        const $set = update.$set || (update.$set = {});
        Object.assign($set, SALE_STATE_DEFAULTS);
    }
    next();
});

// Test hook: exposes the pure helpers for unit tests.
const CLEAR_SALE_STATE_HELPER = {
    SALE_STATE_DEFAULTS,
    PUBLIC_SALE_STATE_DEFAULTS,
    DEATH_REHOME_STATUSES,
    isDeceasedOrRehomed,
    clearSaleStateForAnimal,
    shouldClearSaleStateOnWrite,
};

module.exports = {
    connectDB,
    registerUser,
    loginUser,
    getUserProfileById,
    updateUserProfile, 
    getNextSequence,
    requestEmailVerification,
    verifyEmailAndRegister,
    requestPasswordReset,
    resetPassword,
    requestRecoveryEmailVerification,
    verifyRecoveryEmail,
    getLoginEmailsForRecoveryAddress,
    // Animal functions
    addAnimal,
    handleBulkCreateAnimals,
    getUsersAnimals,
    getAnimalByIdAndUser,
    updateAnimal,
    getArchivedAndSoldAnimals,
    toggleAnimalPublic,
    deleteAnimal,
    recallTransferredAnimal,
    hideViewOnlyAnimal,
    restoreViewOnlyAnimal,
    getHiddenViewOnlyAnimals,
    // AVK (Average Kinship) reference population
    buildAvkPopulationQuery,
    getAvkReferencePopulation,
    // Litter functions
    addLitter,
    adoptLitter,
    getUsersLitters,
    getLittersForAnimal,
    updateLitter,
    // Pedigree functions
    generatePedigree,
    // Public functions
    getPublicProfile,
    getPublicAnimalsByOwner,
    CLEAR_SALE_STATE_HELPER,
};