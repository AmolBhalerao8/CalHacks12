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
  calculateDistance,
  extractApartmentDetails,
  extractManagementName,
  analyzeManagement,
  detectResearchAgent,
  runSecurityResearch,
  runAccessibilityResearch,
  runPetFriendlinessResearch,
  runLifestyleResearch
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
  saveDistanceData,
  loadDistanceData,
  generateLocationKey,
  saveApartmentCoordinates,
  loadApartmentCoordinates,
  saveManagementAnalysis,
  loadManagementAnalysis,
  loadApartmentHTML,
  saveAgentResearch,
  loadAgentResearch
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

  if (allBasicListings.length === 0) {
    console.log('\n❌ No apartments found');
    return [];
  }

  // ===== STAGE 2: Parallel Deep Scrape =====
  console.log('\n' + '='.repeat(80));
  console.log('STAGE 2: DEEP SCRAPE (RAW HTML COLLECTION) - PARALLEL MODE');
  console.log('='.repeat(80));
  
  const urlCache = loadScrapedURLsCache();
  console.log(`\n[Stage 2] Processing ${allBasicListings.length} apartments...`);

  const cachedApartments = [];
  const apartmentsToScrape = [];

  allBasicListings.forEach((listing, index) => {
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

  // Extract detailed info and update metadata
  console.log('\n[Extracting Details] Getting detailed info from HTML...');
  
  for (const [idx, result] of scrapeResults.entries()) {
    if (result.success && result.html) {
      const saved = saveRawHTML(result.html, result.listing, idx + 1);
      
      // Extract detailed apartment information
      console.log(`  [${idx + 1}/${scrapeResults.length}] Extracting details for ${result.listing.address}...`);
      const apartmentDetails = await extractApartmentDetails(result.html, result.listing.address);
      
      // Update metadata with extracted details
      const metadataPath = saved.metadataPath;
      if (fs.existsSync(metadataPath)) {
        try {
          const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
          metadata.details = apartmentDetails.details || {};
          metadata.amenities = apartmentDetails.amenities || [];
          metadata.utilities = apartmentDetails.utilities || {};
          metadata.contact = apartmentDetails.contact || {};
          metadata.pet_policy = apartmentDetails.pet_policy || null;
          metadata.parking = apartmentDetails.parking || null;
          fs.writeFileSync(metadataPath, JSON.stringify(metadata, null, 2));
        } catch (error) {
          console.log(`  ⚠️  Failed to update metadata: ${error.message}`);
        }
      }
      
      newlySavedApartments.push({
        apartment_id: saved.apartmentId,
        ...result.listing,
        htmlFile: saved.htmlPath,
        metadataFile: saved.metadataPath,
        fromCache: false
      });
      
      console.log(`  ✓ Saved & Enriched: ${saved.apartmentId} - ${result.listing.address}`);
      successCount++;
    } else {
      console.log(`  ✗ Skipped: ${result.listing.address} (scrape failed)`);
      failCount++;
    }
  }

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
  console.log('STAGE 3: DISTANCE FILTERING (WITH SMART CACHING)');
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
  
  // Generate unique key for this target location
  const locationKey = generateLocationKey(targetCoords.placeName);
  console.log(`   🔑 Location key: ${locationKey}`);
  
  console.log(`\n⏳ Starting distance calculations in 2 seconds... (Press Ctrl+C to cancel if incorrect)`);
  
  await new Promise(resolve => setTimeout(resolve, 2000));
  
  console.log(`\n[Processing] Checking ${apartments.length} apartments (with caching)...\n`);

  const results = [];
  let cachedDistanceCount = 0;
  let cachedCoordCount = 0;
  let newCalculations = 0;
  
  for (let i = 0; i < apartments.length; i++) {
    const apt = apartments[i];
    console.log(`[${i + 1}/${apartments.length}] ${apt.address}`);

    // Check if distance was already calculated for this apartment + target location
    const cachedDistance = loadDistanceData(apt.apartment_id, locationKey);
    
    if (cachedDistance && cachedDistance.distance) {
      console.log(`  💾 Using cached distance data`);
      console.log(`  📏 Distance: ${cachedDistance.distance.distanceFormatted}`);
      console.log(`  ⏱️  Walking time: ${cachedDistance.distance.durationFormatted}`);
      
      cachedDistanceCount++;
      
      if (cachedDistance.distance.distanceMiles <= distanceFilter.distance) {
        console.log(`  ✅ Within range!`);
        results.push({
          ...apt,
          distance: cachedDistance.distance,
          distanceFile: `${apt.apartment_id}__${locationKey}.json`
        });
      } else {
        console.log(`  ✗ Out of range`);
      }
      continue;
    }

    // Try to load cached coordinates for apartment
    let aptCoords = loadApartmentCoordinates(apt.apartment_id);
    
    if (aptCoords) {
      console.log(`  💾 Using cached coordinates`);
      cachedCoordCount++;
    } else {
      // Geocode apartment address
      aptCoords = await geocodeAddress(apt.address);
      if (!aptCoords) {
        console.log(`  ⚠️  Skipping (geocoding failed)`);
        continue;
      }
      
      // Save coordinates for future use
      saveApartmentCoordinates(apt.apartment_id, aptCoords, aptCoords.placeName);
    }

    // Calculate distance (this is a new calculation)
    const distance = await calculateDistance(aptCoords, targetCoords);
    if (!distance) {
      console.log(`  ⚠️  Skipping (distance calculation failed)`);
      continue;
    }

    newCalculations++;
    console.log(`  📏 Distance: ${distance.distanceFormatted}`);
    console.log(`  ⏱️  Walking time: ${distance.durationFormatted}`);

    // Save distance data for future use
    const distanceData = {
      apartment_id: apt.apartment_id,
      target_location: targetCoords.placeName,
      target_location_key: locationKey,
      target_coordinates: { lat: targetCoords.lat, lon: targetCoords.lon },
      apartment_coordinates: { lat: aptCoords.lat, lon: aptCoords.lon },
      distance: distance,
      calculated_at: new Date().toISOString()
    };

    const distanceFile = saveDistanceData(apt.apartment_id, locationKey, distanceData);

    if (distance.distanceMiles <= distanceFilter.distance) {
      console.log(`  ✅ Within range!`);
      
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
  console.log(`  💾 Distance data from cache: ${cachedDistanceCount}`);
  console.log(`  💾 Coordinates from cache: ${cachedCoordCount}`);
  console.log(`  🆕 New calculations: ${newCalculations}`);
  console.log(`  ✓ Within ${distanceFilter.originalDistance} ${distanceFilter.unit}: ${results.length}`);
  
  if (cachedDistanceCount > 0 || cachedCoordCount > 0) {
    console.log(`\n💰 Saved API costs by reusing cached data!`);
  }

  return results;
}

// ============================================================================
// QUERY TYPE DETECTION
// ============================================================================

function isPriceFilterQuery(query) {
  const pricePatterns = [
    /under\s+\$?[\d,]+/i,
    /below\s+\$?[\d,]+/i,
    /less than\s+\$?[\d,]+/i,
    /max\s+\$?[\d,]+/i,
    /maximum\s+\$?[\d,]+/i,
    /\$?[\d,]+\s+or less/i,
    /cheaper than\s+\$?[\d,]+/i,
    /budget\s+\$?[\d,]+/i,
    /affordable/i,
    /price/i
  ];
  
  return pricePatterns.some(pattern => pattern.test(query));
}

function isManagementAnalysisQuery(query) {
  const keywords = [
    'details', 'detail', 'summary', 'report', 'information', 'info',
    'analysis', 'analyze', 'management', 'review', 'reviews',
    'score', 'rating', 'quality', 'reputation'
  ];
  
  const lowerQuery = query.toLowerCase();
  return keywords.some(keyword => lowerQuery.includes(keyword));
}

// ============================================================================
// DYNAMIC PRICE FILTERING (POST-SEARCH)
// ============================================================================

async function filterByPriceQuery(query) {
  console.log('\n' + '='.repeat(80));
  console.log('PRICE FILTERING');
  console.log('='.repeat(80));
  
  const indexPath = path.join(CONFIG.outputDir, 'apartments_index.json');
  if (!fs.existsSync(indexPath)) {
    console.log('\n❌ No apartments found. Run a search first!');
    return null;
  }

  const apartments = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  console.log(`\n[Filter] Loaded ${apartments.length} apartments from index`);
  
  // Extract max price from query
  const maxPrice = extractMaxPrice(query);
  
  if (!maxPrice) {
    console.log(`\n⚠️  Could not extract price from query: "${query}"`);
    console.log(`Try queries like: "show apartments under $2000" or "less than $1500"`);
    return null;
  }
  
  console.log(`[Filter] Max price: $${maxPrice}`);
  
  // Filter apartments by price
  const filtered = filterByPrice(apartments, maxPrice);
  
  console.log(`\n[Filter] Results:`);
  console.log(`  ✓ Total apartments: ${apartments.length}`);
  console.log(`  ✓ Under $${maxPrice}: ${filtered.length}`);
  console.log(`  ✗ Filtered out: ${apartments.length - filtered.length}`);
  
  if (filtered.length === 0) {
    console.log(`\n❌ No apartments found under $${maxPrice}`);
    return null;
  }
  
  return filtered;
}

// ============================================================================
// STAGE 4: MANAGEMENT ANALYSIS
// ============================================================================

async function runManagementAnalysis() {
  console.log('\n' + '='.repeat(80));
  console.log('STAGE 4: AI-POWERED MANAGEMENT ANALYSIS');
  console.log('='.repeat(80));

  const indexPath = path.join(CONFIG.outputDir, 'apartments_index.json');
  if (!fs.existsSync(indexPath)) {
    console.log('\n❌ No apartments found. Run a search first!');
    return null;
  }

  const apartments = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  
  console.log(`\n[AI Agent] Analyzing ${apartments.length} property managements...`);
  console.log(`This may take a few moments...\n`);

  const results = [];
  let cachedCount = 0;
  let analyzedCount = 0;
  let failedCount = 0;
  
  for (let i = 0; i < apartments.length; i++) {
    const apt = apartments[i];
    console.log(`${'='.repeat(80)}`);
    console.log(`[${i + 1}/${apartments.length}] ${apt.address}`);
    console.log(`Price: ${apt.price}`);
    
    // Check if analysis already exists
    const cachedAnalysis = loadManagementAnalysis(apt.apartment_id);
    
    if (cachedAnalysis) {
      console.log(`💾 Using cached analysis`);
      console.log(`   Management: ${cachedAnalysis.management_name}`);
      console.log(`   Score: ${cachedAnalysis.score}/100 (${cachedAnalysis.rating})`);
      
      results.push({
        ...apt,
        management_analysis: cachedAnalysis
      });
      cachedCount++;
      continue;
    }

    // Load HTML for analysis
    const html = loadApartmentHTML(apt.apartment_id);
    if (!html) {
      console.log(`⚠️  No HTML data available - skipping`);
      failedCount++;
      continue;
    }

    // Extract management name
    const managementName = await extractManagementName(html, apt.address);
    console.log(`   Management: ${managementName}`);

    if (managementName === 'Unknown') {
      console.log(`⚠️  Could not identify management company - skipping detailed analysis`);
      failedCount++;
      continue;
    }

    // Run AI analysis
    const analysis = await analyzeManagement(managementName, apt.address, html);
    
    // Save analysis
    saveManagementAnalysis(apt.apartment_id, analysis);
    
    results.push({
      ...apt,
      management_analysis: analysis
    });
    
    analyzedCount++;
    await new Promise(resolve => setTimeout(resolve, 2000)); // Rate limiting
  }

  console.log(`\n${'='.repeat(80)}`);
  console.log(`[Stage 4 Summary]`);
  console.log(`  ✓ Total properties: ${apartments.length}`);
  console.log(`  💾 From cache: ${cachedCount}`);
  console.log(`  🆕 Newly analyzed: ${analyzedCount}`);
  console.log(`  ⚠️  Skipped: ${failedCount}`);
  
  if (cachedCount > 0) {
    console.log(`\n💰 Saved time by reusing cached analysis!`);
  }

  return results;
}

// ============================================================================
// SPECIALIZED RESEARCH AGENTS
// ============================================================================

function isResearchQuery(query) {
  // Very broad detection for research-type questions
  const researchPatterns = [
    /good for/i, /suitable for/i, /safe/i, /ideal for/i, /best for/i,
    /how (?:is|are)/i, /what about/i, /tell me about/i, /are there/i,
    /is it/i, /does it/i, /do they/i, /nearby/i, /around here/i,
    /in the area/i, /walkable/i, /nightlife/i, /accessibility/i,
    /accessible/i, /pet/i, /dog/i, /cat/i, /crime/i, /homeless/i,
    /hospital/i, /medical/i, /dining/i, /restaurant/i, /bar/i,
    /crime/i, /security/i, /police/i, /safety/i, /saf[et]y/i, // Handle typos
    /wheelchair/i, /disability/i, /mobility/i, /transit/i,
    /night life/i, /club/i, /entertainment/i,
    /shopping/i, /store/i, /mall/i, /grocery/i,
    /gym/i, /fitness/i, /exercise/i, /workout/i,
    /park/i, /green space/i, /outdoor/i,
    /school/i, /education/i, /university/i,
    /clinic/i, /doctor/i, /healthcare/i,
    /lifestyle/i, /quiet/i, /noisy/i, /neighborhood/i,
    /for (?:pets|dogs|cats|kids|families|students|seniors|professionals|drinkers)/i
  ];
  
  // Also check if query is ONLY a question mark with known keywords (handle single-word queries)
  const cleanQuery = query.trim().replace(/[?!.,]/g, '').toLowerCase();
  const singleWordResearch = [
    'safe', 'safety', 'saftey', 'crime', 'security',
    'pet', 'pets', 'dog', 'dogs', 'cat', 'cats',
    'accessible', 'accessibility', 'wheelchair', 'mobility',
    'nightlife', 'lifestyle', 'entertainment', 'dining',
    'shopping', 'gym', 'fitness', 'park', 'transit'
  ];
  
  if (singleWordResearch.includes(cleanQuery)) {
    return true;
  }
  
  return researchPatterns.some(pattern => pattern.test(query));
}

/**
 * Detect and extract K from "keep top K" or "show only K apartments" queries
 */
function parseKeepTopKQuery(query) {
  const patterns = [
    /keep (?:top |first )?(\d+)/i,
    /show (?:only |me |top |first )?(\d+)/i,
    /limit (?:to )?(\d+)/i,
    /first (\d+)/i,
    /top (\d+)/i
  ];
  
  for (const pattern of patterns) {
    const match = query.match(pattern);
    if (match) {
      return parseInt(match[1]);
    }
  }
  return null;
}

/**
 * Detect "look into apartment X" query
 */
function parseLookIntoQuery(query) {
  const patterns = [
    /look (?:into|at|closely at) (?:apartment |apt )?(\d+)/i,
    /show (?:me )?(?:apartment |apt )?(\d+)/i,
    /details? (?:for|of|on) (?:apartment |apt )?(\d+)/i,
    /apartment (\d+) details?/i
  ];
  
  for (const pattern of patterns) {
    const match = query.match(pattern);
    if (match) {
      return parseInt(match[1]);
    }
  }
  return null;
}

/**
 * Keep only first K apartments to reduce computational load
 */
async function keepTopK(k) {
  const indexPath = path.join(CONFIG.outputDir, 'apartments_index.json');
  
  if (!fs.existsSync(indexPath)) {
    console.log('\n❌ No apartments found. Run a search first!');
    return null;
  }
  
  const apartments = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  
  if (k >= apartments.length) {
    console.log(`\n✅ Already have ${apartments.length} apartments (less than ${k}). No filtering needed.`);
    return apartments;
  }
  
  const filtered = apartments.slice(0, k);
  
  console.log('\n' + '='.repeat(80));
  console.log(`FILTER: KEEPING TOP ${k} APARTMENTS`);
  console.log('='.repeat(80));
  console.log(`\n📊 Before: ${apartments.length} apartments`);
  console.log(`📊 After: ${filtered.length} apartments`);
  console.log(`💰 Computational savings: ${apartments.length - filtered.length} fewer apartments to analyze\n`);
  
  // Update index file with filtered list
  fs.writeFileSync(indexPath, JSON.stringify(filtered, null, 2));
  
  console.log('✅ Apartment list updated. Future analysis will only process these apartments.');
  
  return filtered;
}

/**
 * Show detailed view of a single apartment
 */
async function lookIntoApartment(apartmentNumber) {
  const indexPath = path.join(CONFIG.outputDir, 'apartments_index.json');
  
  if (!fs.existsSync(indexPath)) {
    console.log('\n❌ No apartments found. Run a search first!');
    return null;
  }
  
  const apartments = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  
  if (apartmentNumber < 1 || apartmentNumber > apartments.length) {
    console.log(`\n❌ Invalid apartment number. Please choose between 1 and ${apartments.length}.`);
    return null;
  }
  
  const apt = apartments[apartmentNumber - 1];
  const metadataPath = path.join(CONFIG.outputDir, `${apt.apartment_id}.json`);
  
  console.log('\n' + '='.repeat(80));
  console.log(`DETAILED VIEW: APARTMENT #${apartmentNumber}`);
  console.log('='.repeat(80));
  
  if (!fs.existsSync(metadataPath)) {
    console.log('\n❌ Metadata not found for this apartment.');
    return null;
  }
  
  const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
  
  // Basic Info
  console.log(`\n📍 BASIC INFORMATION`);
  console.log(`   Address: ${metadata.address}`);
  console.log(`   Price: ${metadata.price}`);
  console.log(`   URL: ${metadata.listing_url}`);
  console.log(`   ID: ${metadata.apartment_id}`);
  
  // Details
  if (metadata.details) {
    console.log(`\n🏠 APARTMENT DETAILS`);
    if (metadata.details.bedrooms) console.log(`   Bedrooms: ${metadata.details.bedrooms}`);
    if (metadata.details.bathrooms) console.log(`   Bathrooms: ${metadata.details.bathrooms}`);
    if (metadata.details.square_feet) console.log(`   Square Feet: ${metadata.details.square_feet}`);
    if (metadata.details.deposit) console.log(`   Deposit: ${metadata.details.deposit}`);
    if (metadata.details.lease_length) console.log(`   Lease: ${metadata.details.lease_length}`);
  }
  
  // Amenities
  if (metadata.amenities && metadata.amenities.length > 0) {
    console.log(`\n✨ AMENITIES`);
    metadata.amenities.forEach(amenity => console.log(`   • ${amenity}`));
  }
  
  // Utilities
  if (metadata.utilities && Object.keys(metadata.utilities).length > 0) {
    console.log(`\n💡 UTILITIES`);
    Object.entries(metadata.utilities).forEach(([key, value]) => {
      console.log(`   • ${key}: ${value}`);
    });
  }
  
  // Contact Info
  if (metadata.contact) {
    console.log(`\n📞 CONTACT INFORMATION`);
    if (metadata.contact.phone) console.log(`   Phone: ${metadata.contact.phone}`);
    if (metadata.contact.email) console.log(`   Email: ${metadata.contact.email}`);
    if (metadata.contact.office_hours) console.log(`   Office Hours: ${metadata.contact.office_hours}`);
  }
  
  // Management Analysis
  if (metadata.management_analysis) {
    const ma = metadata.management_analysis;
    console.log(`\n🏢 MANAGEMENT ANALYSIS`);
    console.log(`   Company: ${ma.management_name}`);
    console.log(`   Quality Score: ${ma.score}/100 (${ma.rating})`);
    console.log(`   Summary: ${ma.summary}`);
    
    if (ma.strengths && ma.strengths.length > 0) {
      console.log(`\n   ✅ STRENGTHS:`);
      ma.strengths.forEach(s => console.log(`      • ${s}`));
    }
    
    if (ma.concerns && ma.concerns.length > 0) {
      console.log(`\n   ⚠️  CONCERNS:`);
      ma.concerns.forEach(c => console.log(`      • ${c}`));
    }
    
    console.log(`\n   💬 Recommendation: ${ma.recommendation}`);
  }
  
  // Comprehensive Scores
  if (metadata.research_agents && Object.keys(metadata.research_agents).length > 0) {
    console.log(`\n📊 COMPREHENSIVE RESEARCH SCORES`);
    
    const agentInfo = {
      'security': { icon: '🔒', name: 'Security & Safety' },
      'accessibility': { icon: '♿', name: 'Accessibility' },
      'pet_friendliness': { icon: '🐕', name: 'Pet Friendliness' },
      'lifestyle': { icon: '🎭', name: 'Lifestyle & Amenities' }
    };
    
    Object.entries(metadata.research_agents).forEach(([agentType, data]) => {
      const info = agentInfo[agentType] || { icon: '📈', name: agentType };
      console.log(`\n   ${info.icon} ${info.name.toUpperCase()}: ${data.overall_score}/100`);
      
      // Sub-metrics
      if (data.sub_metrics && Object.keys(data.sub_metrics).length > 0) {
        console.log(`      Sub-Metrics:`);
        Object.entries(data.sub_metrics).forEach(([key, score]) => {
          const displayName = key.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
          console.log(`         • ${displayName}: ${score}/100`);
        });
      }
      
      // Key findings
      if (data.key_findings && data.key_findings.length > 0) {
        console.log(`      Key Findings:`);
        data.key_findings.forEach(finding => console.log(`         • ${finding}`));
      }
    });
  }
  
  // Distance info if available
  if (metadata.coordinates) {
    console.log(`\n📍 LOCATION`);
    console.log(`   Coordinates: ${metadata.coordinates.lat}, ${metadata.coordinates.lon}`);
  }
  
  console.log('\n' + '='.repeat(80));
  console.log('💡 Tip: All data is cached. Re-querying is instant!');
  console.log('='.repeat(80));
  
  return [apt];
}

/**
 * Run the appropriate specialized research agent based on user query
 */
async function runResearchAgent(userQuery) {
  // Detect which specialized agent to use
  const agentType = detectResearchAgent(userQuery);
  
  const agentNames = {
    'security': 'Security & Safety',
    'accessibility': 'Accessibility',
    'pet_friendliness': 'Pet Friendliness',
    'lifestyle': 'Lifestyle & Amenities'
  };
  
  console.log('\n' + '='.repeat(80));
  console.log(`${agentNames[agentType].toUpperCase()} RESEARCH AGENT`);
  console.log('='.repeat(80));
  console.log(`\n📋 Query: "${userQuery}"`);
  console.log(`🤖 Using: ${agentNames[agentType]} Agent`);
  console.log(`🎯 Focus: MICRO-LOCATION (street-level) analysis\n`);
  
  const indexPath = path.join(CONFIG.outputDir, 'apartments_index.json');
  if (!fs.existsSync(indexPath)) {
    console.log('\n❌ No apartments found. Run a search first!');
    return null;
  }

  const apartments = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  
  console.log(`[Agent] Analyzing ${apartments.length} apartments...\n`);

  const results = [];
  let cachedCount = 0;
  let researchedCount = 0;
  let failedCount = 0;
  let scores = [];
  
  // Map agent type to research function
  const agentFunctions = {
    'security': runSecurityResearch,
    'accessibility': runAccessibilityResearch,
    'pet_friendliness': runPetFriendlinessResearch,
    'lifestyle': runLifestyleResearch
  };
  
  const researchFunction = agentFunctions[agentType];
  
  for (let i = 0; i < apartments.length; i++) {
    const apt = apartments[i];
    console.log(`${'='.repeat(80)}`);
    console.log(`[${i + 1}/${apartments.length}] ${apt.address}`);
    console.log(`Price: ${apt.price}`);
    
    // Check cache first
    const cachedResearch = loadAgentResearch(apt.apartment_id, agentType);
    
    if (cachedResearch) {
      console.log(`💾 Using cached ${agentType} analysis`);
      console.log(`   Overall Score: ${cachedResearch.overall_score}/100`);
      
      results.push({
        ...apt,
        research_agent: agentType,
        research: cachedResearch
      });
      cachedCount++;
      scores.push(cachedResearch.overall_score);
      continue;
    }

    // Run the specialized agent
    const research = await researchFunction(apt.address);
    
    if (research && research.overall_score > 0) {
      // Save research
      saveAgentResearch(apt.apartment_id, agentType, research);
      
      results.push({
        ...apt,
        research_agent: agentType,
        research: research
      });
      
      researchedCount++;
      scores.push(research.overall_score);
    } else {
      console.log(`⚠️  Research failed - skipping`);
      results.push(apt);
      failedCount++;
    }
    
    // Rate limiting
    await new Promise(resolve => setTimeout(resolve, 2000));
  }

  console.log(`\n${'='.repeat(80)}`);
  console.log(`[Research Summary]`);
  console.log(`  ✓ Total apartments: ${apartments.length}`);
  console.log(`  💾 From cache: ${cachedCount}`);
  console.log(`  🆕 Newly researched: ${researchedCount}`);
  console.log(`  ⚠️  Failed: ${failedCount}`);
  
  if (scores.length > 0) {
    const avgScore = (scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(1);
    const minScore = Math.min(...scores);
    const maxScore = Math.max(...scores);
    console.log(`\n📊 Score Range: ${minScore} - ${maxScore} (avg: ${avgScore})`);
    console.log(`💡 Notice the variation - each street is analyzed independently!`);
  }
  
  if (cachedCount > 0) {
    console.log(`\n💰 Saved time by reusing cached research!`);
  }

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
  console.log(`  - Metadata file (.json) with address, price, URL, analysis\n`);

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
    
    // Show management analysis if available
    if (apt.management_analysis) {
      const ma = apt.management_analysis;
      console.log(`   🏢 Management: ${ma.management_name} - Score: ${ma.score}/100 (${ma.rating})`);
      
      if (ma.strengths && ma.strengths.length > 0) {
        console.log(`      ✅ Key Strengths: ${ma.strengths.slice(0, 2).join(' | ')}`);
      }
      if (ma.concerns && ma.concerns.length > 0) {
        console.log(`      ⚠️  Key Concerns: ${ma.concerns.slice(0, 2).join(' | ')}`);
      }
    }
    
    // Show ALL research scores summary (from metadata)
    const metadataPath = path.join(CONFIG.outputDir, `${apt.apartment_id}.json`);
    if (fs.existsSync(metadataPath)) {
      try {
        const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
        
        // Show comprehensive scores summary
        if (metadata.research_agents && Object.keys(metadata.research_agents).length > 0) {
          console.log(`   📊 COMPREHENSIVE SCORES:`);
          const agentIcons = {
            'security': '🔒',
            'accessibility': '♿',
            'pet_friendliness': '🐕',
            'lifestyle': '🎭'
          };
          const agentNames = {
            'security': 'Security',
            'accessibility': 'Accessibility',
            'pet_friendliness': 'Pet Friendly',
            'lifestyle': 'Lifestyle'
          };
          
          Object.entries(metadata.research_agents).forEach(([agentType, data]) => {
            const icon = agentIcons[agentType] || '📈';
            const name = agentNames[agentType] || agentType;
            console.log(`      ${icon} ${name}: ${data.overall_score}/100`);
          });
        }
        
        // Show latest research details if just completed
        if (apt.research_agent && apt.research) {
          const research = apt.research;
          const agentName = {
            'security': 'Security & Safety',
            'accessibility': 'Accessibility', 
            'pet_friendliness': 'Pet Friendliness',
            'lifestyle': 'Lifestyle & Amenities'
          }[apt.research_agent] || apt.research_agent;
          
          console.log(`\n   🔬 Latest Analysis: ${agentName}`);
          if (research.sources_count > 0) {
            console.log(`   📚 Analyzed ${research.sources_count} web sources`);
          }
          
          // Show key findings
          if (research.key_findings && research.key_findings.length > 0) {
            console.log(`   📝 Key Findings:`);
            research.key_findings.slice(0, 2).forEach(finding => {
              console.log(`      • ${finding}`);
            });
          }
        }
      } catch (error) {
        // Metadata read failed, skip
      }
    }
    
    // Show single research agent if no metadata available
    if (apt.research_agent && apt.research && !fs.existsSync(metadataPath)) {
      const research = apt.research;
      console.log(`   🔬 ${apt.research_agent} Score: ${research.overall_score}/100`);
    }
    
    console.log(`   🔗 URL: ${apt.listing_url || 'N/A'}`);
    console.log('');
  });
  
  console.log(`\n💡 Available Agents:`);
  console.log(`   💰 Price Filter: "show apartments under $2000"`);
  console.log(`   📏 Distance Filter: "within 1 mile of UC Berkeley"`);
  console.log(`   🏢 Management Analysis: "give me details" or "show report"`);
  console.log(`   🔬 AI Research (ANY question): "good for pets?", "safe area?", "for drinkers?"`);
  console.log(`\n📊 Data Files:`);
  console.log(`   - All apartments: apartments_index.json`);
  console.log(`   - Raw HTML: apartment_data/*.html`);
  console.log(`   - Metadata + Research: apartment_data/*.json`);
  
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
  console.log('  ✓ Stage 4: AI-powered management quality analysis & scoring (0-100)');
  console.log('  ✓ Smart caching: Skips already-scraped apartments & analysis');
  console.log('  ✓ Unique apartment IDs for data linking');
  console.log('  🤖 Multi-Agent Framework: Dynamic filtering based on your query!');
  console.log('  🔬 AI Research Agent: Ask ANY question - Gemini researches & scores!');
  console.log('\n🎯 How It Works:');
  console.log('  1️⃣  Search & Collect: "apartments for rent in Berkeley"');
  console.log('      → Collects ALL apartments (no filtering)');
  console.log('  2️⃣  Then ask agents to filter/analyze:');
  console.log('      💰 Price Agent: "show apartments under $2000"');
  console.log('      📏 Distance Agent: "within 1 mile of UC Berkeley"');
  console.log('      🏢 Management Agent: "give me details" or "show report"');
  console.log('      🔬 Research Agent: "good for pets?", "safe area?", "nightlife?"');
  console.log('\n📋 Query Examples:');
  console.log('  Search: "apartments near Chico State"');
  console.log('  View: "look into apartment 3" → See ALL details for a specific apartment!');
  console.log('  Limit: "keep top 20" or "show only 10 apartments" → Reduce computational load!');
  console.log('  Filter: "show me apartments under $1500"');
  console.log('  Filter: "within 2 miles from campus"');
  console.log('  Analyze: "give me management information"');
  console.log('  Research: "is it safe?" → AI researches crime data & scores each apartment!');
  console.log('  Research: "good for pets?" → AI researches parks, vets & scores!');
  console.log('  Research: "wheelchair accessible?" → AI researches transit, healthcare & scores!');
  console.log('\n💡 Tip: Search once, filter many times! All agents work on collected data.');
  console.log('💡 Pro Tip: Use "keep top 20" before expensive analysis to save time/cost!');
  console.log('💡 Pro Tip: Use "look into apartment 3" to see comprehensive info, scores & contacts!');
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
        // Multi-Agent Framework: Route query to appropriate agent/filter
        
        // Viewer: Look into specific apartment
        const aptNumber = parseLookIntoQuery(trimmedQuery);
        if (aptNumber !== null) {
          console.log('\n🔍 Viewer: Apartment Detail View');
          await lookIntoApartment(aptNumber);
        }
        // Filter 0: Keep Top K (limit apartments before expensive analysis)
        else if (parseKeepTopKQuery(trimmedQuery) !== null) {
          const k = parseKeepTopKQuery(trimmedQuery);
          console.log('\n🤖 Filter: Keep Top K Apartments');
          const filtered = await keepTopK(k);
          if (filtered) {
            displaySummary(filtered);
          }
        }
        // Agent 1: Management Analysis
        else if (isManagementAnalysisQuery(trimmedQuery)) {
          console.log('\n🤖 Agent: Management Analysis');
          const results = await runManagementAnalysis();
          if (results) {
            displaySummary(results);
          }
        }
        // Agent 2: Distance Filter
        else if (parseDistanceQuery(trimmedQuery)) {
          console.log('\n🤖 Agent: Distance Filter');
          const filteredApartments = await filterByDistance(trimmedQuery);
          if (filteredApartments && filteredApartments.length > 0) {
            displaySummary(filteredApartments);
          }
        }
        // Agent 3: Price Filter
        else if (isPriceFilterQuery(trimmedQuery)) {
          console.log('\n🤖 Agent: Price Filter');
          const filteredApartments = await filterByPriceQuery(trimmedQuery);
          if (filteredApartments && filteredApartments.length > 0) {
            displaySummary(filteredApartments);
          }
        }
        // Agent 4: AI Research (Generalized - handles ANY question)
        else if (isResearchQuery(trimmedQuery)) {
          console.log('\n🤖 Agent: AI Research');
          console.log('💡 Gemini will research this question for each apartment...');
          const results = await runResearchAgent(trimmedQuery);
          if (results) {
            displaySummary(results);
          }
        }
        // Default: Apartment Search & Collection
        else {
          console.log('\n🤖 Agent: Apartment Search & Collection');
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

