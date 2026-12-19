/** 
 * Script to resync ALL public animals from the Animal collection to PublicAnimal.
 * Run once after adding new fields to buildPublicAnimalFields().
 * 
 * Usage: node scripts/resync-public-animals.js
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), override: true });
const mongoose = require('mongoose');

async function main() {
    console.log('Connecting to MongoDB...');
    await mongoose.connect(process.env.MONGODB_URI);
    console.log('Connected.');

    const { Animal } = require('../database/models');
    const { resyncAnimalToPublicById } = require('../utils/syncPublicAnimals');
    
    console.log('Fetching all public animals (isDisplay: true)...');
    const animals = await Animal.find({ isDisplay: true }).select('id_public').lean();
    
    console.log(`Found ${animals.length} public animals to resync.`);
    
    let success = 0;
    let errors = 0;
    
    for (const animal of animals) {
        try {
            await resyncAnimalToPublicById(animal.id_public);
            success++;
            if (success % 50 === 0) console.log(`  Progress: ${success} synced...`);
        } catch (err) {
            errors++;
            console.error(`[ERROR] Failed for animal ${animal.id_public}:`, err.message);
        }
    }
    
    console.log('\n=== Resync Complete ===');
    console.log(`Synced: ${success}`);
    console.log(`Errors: ${errors}`);
    console.log(`Total public animals: ${animals.length}`);
    
    await mongoose.disconnect();
    console.log('Disconnected.');
}

main().catch(err => {
    console.error('Fatal error:', err);
    process.exit(1);
}).finally(() => {
    mongoose.disconnect().catch(() => {});
});