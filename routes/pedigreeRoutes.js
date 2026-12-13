const express = require('express');
const router = express.Router();
const { generatePedigree } = require('../database/db_service');
const { runLineageSearch, lookupAnimals } = require('../utils/lineageSearch');
// This router requires authMiddleware to be applied in index.js

// --- Pedigree Route Controllers (PROTECTED) ---

const asText = (v) => (typeof v === 'string' ? v.trim().slice(0, 100) : '');

// GET /api/pedigree/search  (Lineage Finder)
// ?scope=own|global &species= &breederId= &breeder= &animalId= &animal= &generations=1..12
// MUST stay above '/:animalId_backend' or "search" would be treated as an animal id.
router.get('/search', async (req, res) => {
    try {
        const scope = req.query.scope === 'global' ? 'global' : 'own';
        const breederId = asText(req.query.breederId);
        const breederName = asText(req.query.breeder);
        const animalId = asText(req.query.animalId);
        const animalName = asText(req.query.animal);
        const species = asText(req.query.species);

        if (!breederId && !breederName && !animalId && !animalName) {
            return res.status(400).json({ message: 'Provide a breeder/user and/or an animal to search for.' });
        }

        const data = await runLineageSearch({
            scope,
            userId: req.user.id,
            breederId,
            breederName,
            animalId,
            animalName,
            species,
            generations: req.query.generations,
        });
        res.status(200).json(data);
    } catch (error) {
        console.error('Error running lineage search:', error);
        res.status(500).json({ message: 'Internal server error during lineage search.' });
    }
});

// GET /api/pedigree/lookup/animals?q=  - autocomplete for the Lineage Finder animal field
router.get('/lookup/animals', async (req, res) => {
    try {
        res.status(200).json(await lookupAnimals(req.user.id, asText(req.query.q), asText(req.query.species)));
    } catch (error) {
        console.error('Error looking up animals:', error);
        res.status(500).json({ message: 'Internal server error during animal lookup.' });
    }
});

// GET /api/pedigree/:animalId_backend
// 1. Generates and returns a nested pedigree structure for the specified animal.
router.get('/:animalId_backend', async (req, res) => {
    try {
        // req.user is added by authMiddleware and contains the user's backend _id
        const appUserId_backend = req.user.id; 
        const animalId_backend = req.params.animalId_backend;
        
        // Optional: Number of generations to trace (default to 4)
        const generations = req.query.generations ? parseInt(req.query.generations, 10) : 4;

        if (isNaN(generations) || generations < 1 || generations > 4) {
            return res.status(400).json({ message: 'Generations must be an integer between 1 and 4.' });
        }

        const pedigreeTree = await generatePedigree(appUserId_backend, animalId_backend, generations);

        // This returns the nested object structure suitable for a 4-generation chart.
        res.status(200).json(pedigreeTree);
    } catch (error) {
        console.error('Error generating pedigree:', error);
        if (error.message.includes('not found') || error.message.includes('does not own')) {
            return res.status(404).json({ message: error.message });
        }
        res.status(500).json({ message: 'Internal server error during pedigree generation.' });
    }
});


module.exports = router;