/**
 * Apartment Finder - Main Orchestration & CLI
 * Coordinates the apartment search process and provides user interface
 */

import readline from 'readline';
import fs from 'fs';
import path from 'path';
import fetch from 'node-fetch';

// Import API services
import { 
  CONFIG,
  searchGoogle,
  scrapeUrl,
  quickExtractListings,
  normalizeQuery,
  interpretLocationWithAI,
  geocodeAddress,
  calculateDistance
} from './api-services.js';

// Import cache management
import {
  generateApartmentId,
  loadScrapedURLsCache,
  isAlreadyScraped,
  saveRawHTML,
  updateMasterIndex,
  checkQueryCache,
  loadApartmentsByIds,
  saveQueryToCache,
  saveDistanceData
} from './cache-manager.js';

// ============================================================================
// FILTERING FUNCTIONS
// ============================================================================

function filterApartmentSites(serpResults) {
  const excludeDomains = [
    'zillow.com',
    'youtube.com',
    'facebook.com',
    'twitter.com',
    'linkedin.com',
    'wikipedia.org',
    'pinterest.com'
  ];

  return serpResults.filter(result => {
    const link = result.link || '';
    const title = (result.title || '').toLowerCase();
    
    const isExcluded = excludeDomains.some(domain => link.includes(domain));
    if (isExcluded) return false;
    
    const apartmentKeywords = ['apartment', 'rental', 'housing', 'rent', 'property', 'lease'];
    const hasKeyword = apartmentKeywords.some(keyword => title.includes(keyword) || link.includes(keyword));
    
    return hasKeyword;
  });
}

// ============================================================================
// PRICE EXTRACTION AND FILTERING
// ============================================================================

function extractMaxPrice(query) {
  const patterns = [
    /under\s+\$?([\d,]+)/i,
    /below\s+\$?([\d,]+)/i,
    /less than\s+\$?([\d,]+)/i,
    /max\s+\$?([\d,]+)/i,
    /maximum\s+\$?([\d,]+)/i,
    /\$?([\d,]+)\s+or less/i,
  ];

  for (const pattern of patterns) {
    const match = query.match(pattern);
    if (match) {
      return parseInt(match[1].replace(/,/g, ''));
    }
  }
  return null;
}

function filterByPrice(listings, maxPrice) {
  if (!maxPrice) return listings;

  return listings.filter(listing => {
    if (!listing.price || listing.price === 'N/A') return true;
    
    const priceMatch = listing.price.match(/\$?([\d,]+)/);
    if (priceMatch) {
      const price = parseInt(priceMatch[1].replace(/,/g, ''));
      return price <= maxPrice;
    }
    return true;
  });
}

// ============================================================================
// DISTANCE QUERY PARSING
// ============================================================================

function parseDistanceQuery(query) {
  const patterns = [
    /within\s+(\d+(?:\.\d+)?)\s+(mile|miles|mi|meter|meters|m|km|kilometer|kilometers)\s+(?:of|from)\s+(.+)/i,
    /less\s+than\s+(\d+(?:\.\d+)?)\s+(mile|miles|mi|meter|meters|m|km|kilometer|kilometers)\s+(?:of|from)\s+(.+)/i,
    /under\s+(\d+(?:\.\d+)?)\s+(mile|miles|mi|meter|meters|m|km|kilometer|kilometers)\s+(?:of|from)\s+(.+)/i,
  ];

  for (const pattern of patterns) {
    const match = query.match(pattern);
    if (match) {
      const distance = parseFloat(match[1]);
      const unit = match[2].toLowerCase();
      const location = match[3].trim();
      
      let distanceInMiles = distance;
      if (unit.startsWith('m') && !unit.startsWith('mi')) {
        distanceInMiles = distance * 0.000621371;
      } else if (unit.startsWith('km')) {
        distanceInMiles = distance * 0.621371;
      }
      
      return { distance: distanceInMiles, unit, originalDistance: distance, location };
    }
  }
  return null;
}

// ============================================================================
// MAIN APARTMENT FINDER LOGIC
// ============================================================================

async function findApartments(userQuery) {
  console.log('\n' + '='.repeat(80));
  console.log('APARTMENT FINDER - INTELLIGENT QUERY CACHING');
  console.log('='.repeat(80));
  console.log(`Query: ${userQuery}\n`);

  // Check query cache first!
  const cachedQueryResult = await checkQueryCache(userQuery);
  
  if (cachedQueryResult && cachedQueryResult.apartment_ids.length > 0) {
    console.log(`\n${'='.repeat(80)}`);
    console.log('USING CACHED RESULTS - SKIPPING STAGE 1 & 2');
    console.log('='.repeat(80));
    console.log(`[Cache] Loading ${cachedQueryResult.apartment_ids.length} apartments from previous search...`);
    
    const apartments = loadApartmentsByIds(cachedQueryResult.apartment_ids);
    
    console.log(`[Cache] ✅ Loaded ${apartments.length} apartments from cache`);
    console.log(`[Cache] 💰 Saved API costs by reusing existing data!`);
    
    return apartments;
  }

  console.log('\n[New Search] Proceeding with Stage 1 & 2...');

  const maxPrice = extractMaxPrice(userQuery);
  if (maxPrice) {
    console.log(`[Filter] Max price detected: $${maxPrice}`);
  }

  // ===== STAGE 1: Find Listing Pages =====
  console.log('\n' + '='.repeat(60));
  console.log('STAGE 1: SCANNING FOR LISTINGS');
  console.log('='.repeat(60));

  const enhancedQuery = `${userQuery} apartments rent`;
  const serpResults = await searchGoogle(enhancedQuery, 10);

  if (serpResults.length === 0) {
    console.log('\n❌ No search results found');
    return [];
  }

  const filteredResults = filterApartmentSites(serpResults);
  const topResults = filteredResults.slice(0, 5);

  console.log(`\n[Stage 1] Found ${topResults.length} relevant sites (excluding Zillow):`);
  topResults.forEach((result, i) => {
    console.log(`  ${i + 1}. ${result.title?.substring(0, 60) || 'N/A'}...`);
    console.log(`     ${result.link || 'N/A'}`);
  });

  if (topResults.length === 0) {
    console.log('\n❌ No relevant sites found');
    return [];
  }

  const allBasicListings = [];
  for (const result of topResults) {
    const url = result.link;
    if (!url) continue;

    console.log(`\n[Stage 1] Scraping: ${url.substring(0, 70)}...`);
    
    const html = await scrapeUrl(url);
    if (!html) {
      console.log(`⚠️  Failed to scrape`);
      continue;
    }

    const listings = await quickExtractListings(html, url);
    if (listings.length > 0) {
      console.log(`✅ Found ${listings.length} listings`);
      allBasicListings.push(...listings);
    } else {
      console.log(`⚠️  No listings extracted`);
    }

    await new Promise(resolve => setTimeout(resolve, 2000));
  }

  console.log(`\n[Stage 1] Total listings found: ${allBasicListings.length}`);

  const filteredListings = filterByPrice(allBasicListings, maxPrice);
  console.log(`[Filter] After price filter: ${filteredListings.length} listings`);

  if (filteredListings.length === 0) {
    console.log('\n❌ No apartments match your criteria');
    return [];
  }

  // ===== STAGE 2: Parallel Deep Scrape =====
  console.log('\n' + '='.repeat(80));
  console.log('STAGE 2: DEEP SCRAPE (RAW HTML COLLECTION) - PARALLEL MODE');
  console.log('='.repeat(80));
  
  const urlCache = loadScrapedURLsCache();
  console.log(`\n[Stage 2] Processing ${filteredListings.length} apartments...`);

  const cachedApartments = [];
  const apartmentsToScrape = [];

  filteredListings.forEach((listing, index) => {
    if (!listing.listing_url || listing.listing_url === 'N/A' || !listing.listing_url.startsWith('http')) {
      console.log(`⚠️  Skipping listing ${index + 1} (no valid URL)`);
      return;
    }

    if (isAlreadyScraped(listing.listing_url, urlCache)) {
      const cached = urlCache.get(listing.listing_url);
      console.log(`[Cache ✓] ${listing.address} (ID: ${cached.apartmentId})`);
      
      cachedApartments.push({
        apartment_id: cached.apartmentId,
        ...listing,
        htmlFile: path.join(CONFIG.outputDir, cached.htmlFile),
        metadataFile: path.join(CONFIG.outputDir, cached.metadataFile),
        fromCache: true
      });
    } else {
      apartmentsToScrape.push({ ...listing, originalIndex: index });
    }
  });

  console.log(`\n[Analysis]`);
  console.log(`  📁 From cache: ${cachedApartments.length}`);
  console.log(`  🌐 Need to scrape: ${apartmentsToScrape.length}`);

  if (apartmentsToScrape.length === 0) {
    console.log(`\n✅ All apartments already cached!`);
    updateMasterIndex(cachedApartments);
    return cachedApartments;
  }

  console.log(`\n[Parallel Scrape] Sending ${apartmentsToScrape.length} requests to Bright Data cloud...`);
  console.log(`⏳ Please wait, processing in parallel...\n`);

  const scrapeJobs = apartmentsToScrape.map((listing, idx) => (async () => {
    const jobNum = idx + 1;
    const totalJobs = apartmentsToScrape.length;
    
    try {
      console.log(`  [${jobNum}/${totalJobs}] 🔄 Scraping: ${listing.address}`);
      
      const response = await fetch(CONFIG.brightdata.endpoint, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${CONFIG.brightdata.apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          zone: CONFIG.brightdata.unlockerZone,
          url: listing.listing_url,
          format: 'raw',
          data_format: 'html'
        }),
        timeout: 60000
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      const html = await response.text();
      console.log(`  [${jobNum}/${totalJobs}] ✅ Success: ${html.length.toLocaleString()} chars`);

      return { success: true, listing, html, htmlLength: html.length };
    } catch (error) {
      console.log(`  [${jobNum}/${totalJobs}] ❌ Failed: ${error.message}`);
      return { success: false, listing, error: error.message };
    }
  })());

  const scrapeResults = await Promise.all(scrapeJobs);

  console.log(`\n[Saving Files] Processing ${scrapeResults.length} results...`);
  const newlySavedApartments = [];
  let successCount = 0;
  let failCount = 0;

  scrapeResults.forEach((result, idx) => {
    if (result.success && result.html) {
      const saved = saveRawHTML(result.html, result.listing, idx + 1);
      
      newlySavedApartments.push({
        apartment_id: saved.apartmentId,
        ...result.listing,
        htmlFile: saved.htmlPath,
        metadataFile: saved.metadataPath,
        fromCache: false
      });
      
      console.log(`  ✓ Saved: ${saved.apartmentId} - ${result.listing.address}`);
      successCount++;
    } else {
      console.log(`  ✗ Skipped: ${result.listing.address} (scrape failed)`);
      failCount++;
    }
  });

  const savedApartments = [...cachedApartments, ...newlySavedApartments];

  console.log(`\n[Stage 2 Summary]`);
  console.log(`  ✅ Successfully scraped: ${successCount}`);
  console.log(`  ❌ Failed to scrape: ${failCount}`);
  console.log(`  📁 From cache: ${cachedApartments.length}`);
  console.log(`  📊 Total apartments: ${savedApartments.length}`);

  updateMasterIndex(savedApartments);

  // Save query to cache
  console.log('\n[Query Cache] Saving query for future reference...');
  const normalized = await normalizeQuery(userQuery);
  const apartmentIds = savedApartments.map(apt => apt.apartment_id);
  
  const queryData = {
    original_query: userQuery,
    normalized: normalized,
    timestamp: new Date().toISOString(),
    apartment_ids: apartmentIds,
    apartment_count: apartmentIds.length
  };
  
  saveQueryToCache(queryData);

  return savedApartments;
}

// ============================================================================
// STAGE 3: DISTANCE FILTERING
// ============================================================================

async function filterByDistance(query) {
  console.log('\n' + '='.repeat(80));
  console.log('STAGE 3: DISTANCE FILTERING');
  console.log('='.repeat(80));

  const distanceFilter = parseDistanceQuery(query);
  if (!distanceFilter) {
    console.log('\n❌ Could not parse distance query');
    console.log('Example: "within 1 mile of UC Berkeley" or "less than 2 miles from Chico State"');
    return null;
  }

  console.log(`\n[Filter] Distance: ${distanceFilter.originalDistance} ${distanceFilter.unit}`);
  console.log(`[Filter] User Query: ${distanceFilter.location}`);

  const indexPath = path.join(CONFIG.outputDir, 'apartments_index.json');
  if (!fs.existsSync(indexPath)) {
    console.log('\n❌ No apartments found. Run a search first!');
    return null;
  }

  const apartments = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  
  const interpretation = await interpretLocationWithAI(distanceFilter.location, apartments);
  const locationToGeocode = interpretation.corrected_location;

  if (interpretation.confidence === 'low') {
    console.log(`\n⚠️  Warning: Low confidence in location interpretation`);
  }

  console.log(`\n[Geocoding] Searching for: "${locationToGeocode}"`);
  const targetCoords = await geocodeAddress(locationToGeocode, false);
  if (!targetCoords) {
    console.log(`❌ Could not find location: ${locationToGeocode}`);
    console.log(`💡 Try being more specific (e.g., add city and state)`);
    return null;
  }

  console.log(`\n✅ FOUND LOCATION: ${targetCoords.placeName}`);
  console.log(`   📍 Coordinates: ${targetCoords.lat.toFixed(4)}, ${targetCoords.lon.toFixed(4)}`);
  console.log(`\n⏳ Starting distance calculations in 2 seconds... (Press Ctrl+C to cancel if incorrect)`);
  
  await new Promise(resolve => setTimeout(resolve, 2000));
  
  console.log(`\n[Processing] Calculating distances for ${apartments.length} apartments...\n`);

  const results = [];
  
  for (let i = 0; i < apartments.length; i++) {
    const apt = apartments[i];
    console.log(`[${i + 1}/${apartments.length}] ${apt.address}`);

    const aptCoords = await geocodeAddress(apt.address);
    if (!aptCoords) {
      console.log(`  ⚠️  Skipping (geocoding failed)`);
      continue;
    }

    const distance = await calculateDistance(aptCoords, targetCoords);
    if (!distance) {
      console.log(`  ⚠️  Skipping (distance calculation failed)`);
      continue;
    }

    console.log(`  📏 Distance: ${distance.distanceFormatted}`);
    console.log(`  ⏱️  Walking time: ${distance.durationFormatted}`);

    if (distance.distanceMiles <= distanceFilter.distance) {
      console.log(`  ✅ Within range!`);
      
      const distanceData = {
        apartment_id: apt.apartment_id,
        target_location: targetCoords.placeName,
        target_coordinates: { lat: targetCoords.lat, lon: targetCoords.lon },
        apartment_coordinates: { lat: aptCoords.lat, lon: aptCoords.lon },
        distance: distance,
        calculated_at: new Date().toISOString()
      };

      const distanceFile = saveDistanceData(apt.apartment_id, distanceData);

      results.push({
        ...apt,
        distance: distance,
        distanceFile: distanceFile
      });
    } else {
      console.log(`  ✗ Out of range (${distance.distanceFormatted} > ${distanceFilter.originalDistance} ${distanceFilter.unit})`);
    }

    await new Promise(resolve => setTimeout(resolve, 500));
  }

  console.log(`\n[Stage 3 Summary]`);
  console.log(`  ✓ Total apartments checked: ${apartments.length}`);
  console.log(`  ✓ Within ${distanceFilter.originalDistance} ${distanceFilter.unit}: ${results.length}`);

  return results;
}

// ============================================================================
// DISPLAY FUNCTIONS
// ============================================================================

function displaySummary(apartments) {
  console.log('\n' + '='.repeat(80));
  console.log('FINAL RESULTS');
  console.log('='.repeat(80));

  if (apartments.length === 0) {
    console.log('\n❌ No apartments found');
    return;
  }

  const fromCache = apartments.filter(apt => apt.fromCache).length;

  console.log(`\n📁 All data saved to: ${CONFIG.outputDir}/\n`);
  console.log(`Each apartment has:`);
  console.log(`  - Raw HTML file (.html)`);
  console.log(`  - Metadata file (.json) with address, price, URL\n`);

  console.log(`Summary of apartments:\n`);
  apartments.forEach((apt, i) => {
    const cacheIndicator = apt.fromCache ? '[CACHED]' : '[NEW]';
    console.log(`${i + 1}. ${cacheIndicator} ${apt.address || 'N/A'}`);
    console.log(`   🆔 ID: ${apt.apartment_id || 'N/A'}`);
    console.log(`   💰 Price: ${apt.price || 'N/A'}`);
    
    if (apt.distance) {
      console.log(`   📏 Distance: ${apt.distance.distanceFormatted}`);
      console.log(`   ⏱️  Walking: ${apt.distance.durationFormatted}`);
    }
    
    console.log(`   🔗 URL: ${apt.listing_url || 'N/A'}`);
    console.log('');
  });
  
  console.log(`\n💡 Next steps:`);
  console.log(`   1. Filter by distance: "within 1 mile of UC Berkeley"`);
  console.log(`   2. Process HTML files to extract full details`);
  console.log(`   3. Link additional data sources using apartment_id`);
  console.log(`   4. Check apartments_index.json for complete apartment registry`);
  
  if (fromCache > 0) {
    console.log(`\n💰 Saved resources: Skipped re-scraping ${fromCache} apartments!`);
  }
}

// ============================================================================
// CLI INTERFACE
// ============================================================================

async function main() {
  console.log('\n' + '='.repeat(80));
  console.log('APARTMENT RENTAL FINDER - AI-POWERED WITH INTELLIGENT CACHING');
  console.log('Powered by Bright Data + Google Gemini + Mapbox');
  console.log('='.repeat(80));
  console.log('\nFeatures:');
  console.log('  🧠 Stage 0: AI detects similar queries - reuses existing data instantly!');
  console.log('  ✓ Stage 1: Quick scan for address, price, URL (if not cached)');
  console.log('  ✓ Stage 2: Parallel deep scrape - 6-8x faster!');
  console.log('  ✓ Stage 3: Distance filtering with Mapbox + AI location correction');
  console.log('  ✓ Smart caching: Skips already-scraped apartments');
  console.log('  ✓ Unique apartment IDs for data linking');
  console.log('  ✓ Price filtering (e.g., "under $2000")');
  console.log('\nQuery Examples:');
  console.log('  - "apartments for rent in Berkeley"');
  console.log('  - "apartments near Chico State under $1500"');
  console.log('  - "housing near Berkeley campus" (AI knows this = "apartments near UC Berkeley")');
  console.log('  - "within 1 mile of UC Berkeley" (distance filter)');
  console.log('  - "less than 2 miles from Chico State" (distance filter)');
  console.log('\n💡 Tip: Repeat searches are instant! AI detects similar queries automatically.');
  console.log('\nType "exit" to quit\n');

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  const askQuestion = () => {
    rl.question('Enter your query: ', async (query) => {
      const trimmedQuery = query.trim();

      if (trimmedQuery.toLowerCase() === 'exit') {
        console.log('\nGoodbye!');
        rl.close();
        process.exit(0);
      }

      if (!trimmedQuery) {
        console.log('Please enter a valid query.\n');
        askQuestion();
        return;
      }

      try {
        const distanceFilter = parseDistanceQuery(trimmedQuery);
        
        if (distanceFilter) {
          const filteredApartments = await filterByDistance(trimmedQuery);
          if (filteredApartments && filteredApartments.length > 0) {
            displaySummary(filteredApartments);
          }
        } else {
          const apartments = await findApartments(trimmedQuery);
          displaySummary(apartments);
        }
      } catch (error) {
        console.error(`\n❌ Error: ${error.message}`);
        console.error(error.stack);
      }

      console.log('\n' + '-'.repeat(80) + '\n');
      askQuestion();
    });
  };

  askQuestion();
}

main().catch(error => {
  console.error('Fatal error:', error);
  process.exit(1);
});


