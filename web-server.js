/**
 * Web Server for Apartment Finder
 * Provides web interface while maintaining CLI backend flow
 */

import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import fetch from 'node-fetch';

// Import backend functions
import { 
  CONFIG,
  searchGoogle,
  scrapeUrl,
  quickExtractListings,
  extractApartmentDetails,
  extractManagementName,
  analyzeManagement,
  detectResearchAgent,
  runSecurityResearch,
  runAccessibilityResearch,
  runPetFriendlinessResearch,
  runLifestyleResearch,
  interpretLocationWithAI,
  geocodeAddress,
  calculateDistance
} from './api-services.js';

import {
  generateApartmentId,
  loadScrapedURLsCache,
  isAlreadyScraped,
  saveRawHTML,
  checkQueryCache,
  loadApartmentsByIds,
  saveQueryToCache,
  saveManagementAnalysis,
  loadManagementAnalysis,
  loadApartmentHTML,
  saveAgentResearch,
  loadAgentResearch,
  saveDistanceData,
  loadDistanceData,
  generateLocationKey,
  saveApartmentCoordinates,
  loadApartmentCoordinates
} from './cache-manager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = 3000;

// Middleware
app.use(express.json());
app.use(express.static('public'));

// Store active SSE connections
const clients = new Map();

// Helper function to send messages to frontend
function sendToClient(clientId, type, data) {
  const client = clients.get(clientId);
  if (client) {
    try {
      client.write(`data: ${JSON.stringify({ type, data })}\n\n`);
    } catch (error) {
      console.error('Error sending to client:', error.message);
      clients.delete(clientId);
    }
  }
}

// Helper functions for query detection
function parseLookIntoQuery(query) {
  const patterns = [
    /look (?:into|at|closely at) (?:apartment |apt )?(\d+)/i,
    /show (?:me )?(?:apartment |apt )?(\d+)/i,
    /details? (?:for|of|on) (?:apartment |apt )?(\d+)/i,
    /apartment (\d+) details?/i
  ];
  for (const pattern of patterns) {
    const match = query.match(pattern);
    if (match) return parseInt(match[1]);
  }
  return null;
}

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
    if (match) return parseInt(match[1]);
  }
  return null;
}

function isManagementAnalysisQuery(query) {
  const keywords = ['detail', 'report', 'summary', 'information', 'analysis', 'management', 'review', 'quality', 'score'];
  return keywords.some(keyword => query.toLowerCase().includes(keyword));
}

function filterApartmentSites(serpResults) {
  const excludeDomains = ['zillow.com', 'youtube.com', 'facebook.com', 'twitter.com'];
  return serpResults.filter(result => {
    const link = result.link || '';
    const isExcluded = excludeDomains.some(domain => link.includes(domain));
    if (isExcluded) return false;
    const apartmentKeywords = ['apartment', 'rental', 'housing', 'rent', 'property'];
    const title = (result.title || '').toLowerCase();
    return apartmentKeywords.some(keyword => link.includes(keyword) || title.includes(keyword));
  });
}

// Main apartment search function
async function findApartments(userQuery, clientId) {
  sendToClient(clientId, 'log', 'APARTMENT FINDER - INTELLIGENT QUERY CACHING');
  
  // Check cache
  const cachedQueryResult = await checkQueryCache(userQuery);
  if (cachedQueryResult && cachedQueryResult.apartment_ids.length > 0) {
    sendToClient(clientId, 'log', 'USING CACHED RESULTS - SKIPPING STAGE 1 & 2');
    const apartments = loadApartmentsByIds(cachedQueryResult.apartment_ids);
    
    // IMPORTANT: REPLACE the index (not merge) so subsequent filters work on THESE apartments only
    const indexPath = path.join(CONFIG.outputDir, 'apartments_index.json');
    fs.writeFileSync(indexPath, JSON.stringify(apartments, null, 2));
    sendToClient(clientId, 'log', `✓ Working with ${apartments.length} apartments`);
    
    const enriched = enrichApartmentsWithMetadata(apartments);
    sendToClient(clientId, 'apartments', enriched);
    return apartments;
  }
  
  sendToClient(clientId, 'log', 'New Search - Proceeding with Stage 1 & 2...');
  
  // Stage 1: Search
  sendToClient(clientId, 'log', 'STAGE 1: SCANNING FOR LISTINGS');
  const enhancedQuery = `${userQuery} apartments rent`;
  const serpResults = await searchGoogle(enhancedQuery, 10);
  
  if (serpResults.length === 0) {
    sendToClient(clientId, 'error', 'No search results found');
    return [];
  }
  
  const filteredResults = filterApartmentSites(serpResults);
  const topResults = filteredResults.slice(0, 5);
  
  sendToClient(clientId, 'log', `Found ${topResults.length} relevant sites`);
  
  const allBasicListings = [];
  for (const result of topResults) {
    const url = result.link;
    if (!url) continue;
    
    sendToClient(clientId, 'log', `Scraping: ${url.substring(0, 70)}...`);
    const html = await scrapeUrl(url);
    
    if (html) {
      const listings = await quickExtractListings(html, url);
      allBasicListings.push(...listings);
      sendToClient(clientId, 'log', `✅ Found ${listings.length} listings`);
    }
    
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  
  sendToClient(clientId, 'log', `Total listings found: ${allBasicListings.length}`);
  
  if (allBasicListings.length === 0) {
    sendToClient(clientId, 'error', 'No apartments found');
    return [];
  }
  
  // Stage 2: Deep scrape
  sendToClient(clientId, 'log', 'STAGE 2: DEEP SCRAPE - PARALLEL MODE');
  
  const urlCache = loadScrapedURLsCache();
  const cachedApartments = [];
  const apartmentsToScrape = [];
  
  allBasicListings.forEach((listing) => {
    if (!listing.listing_url || !listing.listing_url.startsWith('http')) return;
    
    if (isAlreadyScraped(listing.listing_url, urlCache)) {
      const cached = urlCache.get(listing.listing_url);
      cachedApartments.push({
        apartment_id: cached.apartmentId,
        ...listing,
        fromCache: true
      });
    } else {
      apartmentsToScrape.push(listing);
    }
  });
  
  sendToClient(clientId, 'log', `From cache: ${cachedApartments.length}, Need to scrape: ${apartmentsToScrape.length}`);
  
  // Parallel scraping
  const scrapeJobs = apartmentsToScrape.map((listing) => (async () => {
    try {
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
      
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const html = await response.text();
      return { success: true, listing, html };
    } catch (error) {
      return { success: false, listing, error: error.message };
    }
  })());
  
  const scrapeResults = await Promise.all(scrapeJobs);
  const newlySavedApartments = [];
  
  // Extract details and save
  for (const result of scrapeResults) {
    if (result.success && result.html) {
      const saved = saveRawHTML(result.html, result.listing, 1);
      
      // Extract details
      const apartmentDetails = await extractApartmentDetails(result.html, result.listing.address);
      
      // Update metadata
      const metadataPath = saved.metadataPath;
      if (fs.existsSync(metadataPath)) {
        const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
        metadata.details = apartmentDetails.details || {};
        metadata.amenities = apartmentDetails.amenities || [];
        metadata.utilities = apartmentDetails.utilities || {};
        metadata.contact = apartmentDetails.contact || {};
        metadata.pet_policy = apartmentDetails.pet_policy || null;
        metadata.parking = apartmentDetails.parking || null;
        fs.writeFileSync(metadataPath, JSON.stringify(metadata, null, 2));
      }
      
      newlySavedApartments.push({
        apartment_id: saved.apartmentId,
        ...result.listing,
        fromCache: false
      });
      
      sendToClient(clientId, 'log', `✓ Saved: ${saved.apartmentId}`);
    }
  }
  
  const savedApartments = [...cachedApartments, ...newlySavedApartments];
  
  // REPLACE the index with current search results (don't merge with historical data)
  const indexPath = path.join(CONFIG.outputDir, 'apartments_index.json');
  fs.writeFileSync(indexPath, JSON.stringify(savedApartments, null, 2));
  sendToClient(clientId, 'log', `✓ Working with ${savedApartments.length} apartments`);
  
  // Save to query cache
  await saveQueryToCache({
    original_query: userQuery,
    apartment_ids: savedApartments.map(apt => apt.apartment_id)
  });
  
  const enriched = enrichApartmentsWithMetadata(savedApartments);
  sendToClient(clientId, 'apartments', enriched);
  return savedApartments;
}

// Look into apartment
async function lookIntoApartment(aptNumber, clientId) {
  const indexPath = path.join(CONFIG.outputDir, 'apartments_index.json');
  if (!fs.existsSync(indexPath)) {
    sendToClient(clientId, 'error', 'No apartments found');
    return null;
  }
  
  const apartments = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  if (aptNumber < 1 || aptNumber > apartments.length) {
    sendToClient(clientId, 'error', 'Invalid apartment number');
    return null;
  }
  
  const apt = apartments[aptNumber - 1];
  const metadataPath = path.join(CONFIG.outputDir, `${apt.apartment_id}.json`);
  
  if (fs.existsSync(metadataPath)) {
    const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
    sendToClient(clientId, 'apartment_detail', metadata);
    return [metadata];
  }
  
  return null;
}

// Keep top K
async function keepTopK(k, clientId) {
  const indexPath = path.join(CONFIG.outputDir, 'apartments_index.json');
  if (!fs.existsSync(indexPath)) {
    sendToClient(clientId, 'error', 'No apartments found');
    return null;
  }
  
  const apartments = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  const filtered = apartments.slice(0, k);
  fs.writeFileSync(indexPath, JSON.stringify(filtered, null, 2));
  
  sendToClient(clientId, 'log', `Kept top ${k} apartments`);
  const enriched = enrichApartmentsWithMetadata(filtered);
  sendToClient(clientId, 'apartments', enriched);
  return filtered;
}

// Management analysis
async function runManagementAnalysisWeb(clientId) {
  const indexPath = path.join(CONFIG.outputDir, 'apartments_index.json');
  if (!fs.existsSync(indexPath)) {
    sendToClient(clientId, 'error', 'No apartments found');
    return null;
  }
  
  const apartments = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  const results = [];
  
  for (const apt of apartments) {
    const cachedAnalysis = loadManagementAnalysis(apt.apartment_id);
    
    if (cachedAnalysis) {
      sendToClient(clientId, 'log', `💾 Using cached analysis for ${apt.address}`);
      results.push({ ...apt, management_analysis: cachedAnalysis });
      continue;
    }
    
    const html = loadApartmentHTML(apt.apartment_id);
    if (!html) continue;
    
    const managementName = await extractManagementName(html, apt.address);
    if (managementName === 'Unknown') continue;
    
    sendToClient(clientId, 'log', `Analyzing management: ${managementName}`);
    const analysis = await analyzeManagement(managementName, apt.address, html);
    saveManagementAnalysis(apt.apartment_id, analysis);
    
    results.push({ ...apt, management_analysis: analysis });
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  
  const enriched = enrichApartmentsWithMetadata(results);
  sendToClient(clientId, 'apartments', enriched);
  return results;
}

// Helper to load current apartments
function loadCurrentApartments() {
  const indexPath = path.join(CONFIG.outputDir, 'apartments_index.json');
  if (!fs.existsSync(indexPath)) return [];
  return JSON.parse(fs.readFileSync(indexPath, 'utf8'));
}

// Enrich apartments with full metadata for frontend display
function enrichApartmentsWithMetadata(apartments) {
  return apartments.map(apt => {
    const metadataPath = path.join(CONFIG.outputDir, `${apt.apartment_id}.json`);
    
    if (fs.existsSync(metadataPath)) {
      try {
        const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
        
        // Merge all metadata into apartment object
        return {
          ...apt,
          listing_url: metadata.listing_url || apt.listing_url || null,
          details: metadata.details || {},
          amenities: metadata.amenities || [],
          utilities: metadata.utilities || {},
          contact: metadata.contact || {},
          coordinates: metadata.coordinates || null,
          management_analysis: metadata.management_analysis || null,
          // Extract top-level scores for easy display
          security_score: metadata.research_agents?.security?.overall_score || null,
          accessibility_score: metadata.research_agents?.accessibility?.overall_score || null,
          pet_friendliness_score: metadata.research_agents?.pet_friendliness?.overall_score || null,
          lifestyle_score: metadata.research_agents?.lifestyle?.overall_score || null,
          // Include full research data
          research_agents: metadata.research_agents || {}
        };
      } catch (error) {
        console.error(`Error loading metadata for ${apt.apartment_id}:`, error);
      }
    }
    
    return apt;
  });
}

// Distance filter implementation
function parseDistanceQuery(query) {
  const patterns = [
    /within\s+([\d.]+)\s*(miles?|kilometers?|km|mi)\s+(?:of|from)\s+(.+)/i,
    /less than\s+([\d.]+)\s*(miles?|kilometers?|km|mi)\s+(?:of|from)\s+(.+)/i,
    /under\s+([\d.]+)\s*(miles?|kilometers?|km|mi)\s+(?:of|from)\s+(.+)/i,
  ];
  for (const pattern of patterns) {
    const match = query.match(pattern);
    if (match) {
      let distance = parseFloat(match[1]);
      const unit = match[2].toLowerCase();
      const location = match[3].trim();
      if (unit.startsWith('km') || unit.startsWith('kilometer')) {
        distance = distance * 0.621371;
      }
      return { distance, location };
    }
  }
  return null;
}

// Price filter implementation
function isPriceFilterQuery(query) {
  const pricePatterns = [
    /under\s+\$?([\d,]+)/i,
    /below\s+\$?([\d,]+)/i,
    /less than\s+\$?([\d,]+)/i,
    /cheaper than\s+\$?([\d,]+)/i,
    /max\s+\$?([\d,]+)/i
  ];
  return pricePatterns.some(pattern => pattern.test(query));
}

function extractMaxPrice(query) {
  const patterns = [
    /under\s+\$?([\d,]+)/i,
    /below\s+\$?([\d,]+)/i,
    /less than\s+\$?([\d,]+)/i,
    /max\s+\$?([\d,]+)/i,
  ];
  for (const pattern of patterns) {
    const match = query.match(pattern);
    if (match) {
      return parseInt(match[1].replace(/,/g, ''));
    }
  }
  return null;
}

function filterByPrice(apartments, maxPrice) {
  return apartments.filter(apt => {
    const priceStr = apt.price || '';
    const priceMatch = priceStr.match(/\$?([\d,]+)/);
    if (priceMatch) {
      const price = parseInt(priceMatch[1].replace(/,/g, ''));
      return price <= maxPrice;
    }
    return true;
  });
}

// Research query detection (VERY BROAD - like CLI)
function isResearchQuery(query) {
  const researchPatterns = [
    /good for/i, /suitable for/i, /safe/i, /ideal for/i, /best for/i,
    /how (?:is|are)/i, /what about/i, /tell me about/i, /are there/i,
    /is it/i, /does it/i, /do they/i, /nearby/i, /around here/i,
    /crime/i, /security/i, /police/i, /safety/i, /saf[et]y/i, // Handle typos
    /pet/i, /dog/i, /cat/i, /animal/i,
    /wheelchair/i, /accessible/i, /disability/i, /mobility/i, /transit/i,
    /nightlife/i, /night life/i, /restaurant/i, /bar/i, /club/i, /entertainment/i,
    /shopping/i, /store/i, /mall/i, /grocery/i,
    /gym/i, /fitness/i, /exercise/i, /workout/i,
    /park/i, /green space/i, /outdoor/i,
    /school/i, /education/i, /university/i,
    /hospital/i, /clinic/i, /doctor/i, /medical/i, /healthcare/i,
    /about/i, /lifestyle/i, /walkable/i, /quiet/i, /noisy/i, /neighborhood/i,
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

// Full distance filter implementation (same as CLI)
async function filterByDistanceWeb(query, clientId) {
  sendToClient(clientId, 'log', 'STAGE 3: DISTANCE FILTERING (WITH SMART CACHING)');
  
  const distanceFilter = parseDistanceQuery(query);
  if (!distanceFilter) {
    sendToClient(clientId, 'error', 'Could not parse distance query');
    return null;
  }
  
  sendToClient(clientId, 'log', `Distance: ${distanceFilter.distance} miles`);
  sendToClient(clientId, 'log', `Location: ${distanceFilter.location}`);
  
  const apartments = loadCurrentApartments();
  if (apartments.length === 0) {
    sendToClient(clientId, 'error', 'No apartments found. Run a search first!');
    return null;
  }
  
  // AI interprets and corrects the location
  sendToClient(clientId, 'log', 'AI interpreting location...');
  const interpretation = await interpretLocationWithAI(distanceFilter.location, apartments);
  const locationToGeocode = interpretation.corrected_location;
  
  sendToClient(clientId, 'log', `Geocoding: "${locationToGeocode}"`);
  const targetCoords = await geocodeAddress(locationToGeocode, false);
  
  if (!targetCoords) {
    sendToClient(clientId, 'error', `Could not find location: ${locationToGeocode}`);
    return null;
  }
  
  sendToClient(clientId, 'log', `✅ Found: ${targetCoords.placeName}`);
  const locationKey = generateLocationKey(targetCoords.placeName);
  
  sendToClient(clientId, 'log', `Calculating distances for ${apartments.length} apartments...`);
  
  const results = [];
  let cachedCount = 0;
  let newCalculations = 0;
  
  for (let i = 0; i < apartments.length; i++) {
    const apt = apartments[i];
    sendToClient(clientId, 'log', `[${i + 1}/${apartments.length}] ${apt.address}`);
    
    // Check cache first
    const cachedDistance = loadDistanceData(apt.apartment_id, locationKey);
    
    if (cachedDistance && cachedDistance.distance) {
      sendToClient(clientId, 'log', `  💾 Cached: ${cachedDistance.distance.distanceFormatted}`);
      cachedCount++;
      
      if (cachedDistance.distance.distanceMiles <= distanceFilter.distance) {
        results.push({
          ...apt,
          distance: cachedDistance.distance
        });
      }
      continue;
    }
    
    // Get apartment coordinates
    let aptCoords = loadApartmentCoordinates(apt.apartment_id);
    
    if (!aptCoords) {
      aptCoords = await geocodeAddress(apt.address);
      if (aptCoords) {
        saveApartmentCoordinates(apt.apartment_id, aptCoords, aptCoords.placeName);
      }
    }
    
    if (!aptCoords) {
      sendToClient(clientId, 'log', `  ⚠️ Could not geocode`);
      continue;
    }
    
    // Calculate distance
    const distanceData = await calculateDistance(aptCoords, targetCoords);
    
    if (distanceData) {
      saveDistanceData(apt.apartment_id, locationKey, { distance: distanceData });
      sendToClient(clientId, 'log', `  📏 ${distanceData.distanceFormatted}`);
      newCalculations++;
      
      if (distanceData.distanceMiles <= distanceFilter.distance) {
        results.push({
          ...apt,
          distance: distanceData
        });
      }
    }
    
    await new Promise(resolve => setTimeout(resolve, 500)); // Rate limiting
  }
  
  sendToClient(clientId, 'log', `✅ Found ${results.length} apartments within ${distanceFilter.distance} miles`);
  sendToClient(clientId, 'log', `💾 Cached: ${cachedCount}, New: ${newCalculations}`);
  
  // Update index with filtered results
  const indexPath = path.join(CONFIG.outputDir, 'apartments_index.json');
  fs.writeFileSync(indexPath, JSON.stringify(results, null, 2));
  
  return results;
}

// Full research agent implementation (same as CLI)
async function runResearchAgentWeb(userQuery, clientId) {
  const agentType = detectResearchAgent(userQuery);
  
  const agentNames = {
    'security': 'Security & Safety',
    'accessibility': 'Accessibility',
    'pet_friendliness': 'Pet Friendliness',
    'lifestyle': 'Lifestyle & Amenities'
  };
  
  sendToClient(clientId, 'log', `${agentNames[agentType].toUpperCase()} RESEARCH AGENT`);
  sendToClient(clientId, 'log', `Query: "${userQuery}"`);
  sendToClient(clientId, 'log', `Using: ${agentNames[agentType]} Agent`);
  sendToClient(clientId, 'log', 'Focus: MICRO-LOCATION (street-level) analysis');
  
  const apartments = loadCurrentApartments();
  
  if (apartments.length === 0) {
    sendToClient(clientId, 'error', 'No apartments found. Run a search first!');
    return null;
  }
  
  sendToClient(clientId, 'log', `Analyzing ${apartments.length} apartments...`);
  
  const agentFunctions = {
    'security': runSecurityResearch,
    'accessibility': runAccessibilityResearch,
    'pet_friendliness': runPetFriendlinessResearch,
    'lifestyle': runLifestyleResearch
  };
  
  const researchFunction = agentFunctions[agentType];
  const results = [];
  let cachedCount = 0;
  let researchedCount = 0;
  let scores = [];
  
  for (let i = 0; i < apartments.length; i++) {
    const apt = apartments[i];
    sendToClient(clientId, 'log', `[${i + 1}/${apartments.length}] ${apt.address}`);
    
    // Check cache first
    const cachedResearch = loadAgentResearch(apt.apartment_id, agentType);
    
    if (cachedResearch) {
      sendToClient(clientId, 'log', `  💾 Cached score: ${cachedResearch.overall_score}/100`);
      results.push({
        ...apt,
        research_agent: agentType,
        research: cachedResearch
      });
      cachedCount++;
      scores.push(cachedResearch.overall_score);
      continue;
    }
    
    // Run research
    sendToClient(clientId, 'log', `  🔍 Researching...`);
    const research = await researchFunction(apt.address);
    
    if (research && research.overall_score > 0) {
      saveAgentResearch(apt.apartment_id, agentType, research);
      sendToClient(clientId, 'log', `  ✅ Score: ${research.overall_score}/100`);
      
      results.push({
        ...apt,
        research_agent: agentType,
        research: research
      });
      
      researchedCount++;
      scores.push(research.overall_score);
    } else {
      sendToClient(clientId, 'log', `  ⚠️ Research failed`);
      results.push(apt);
    }
    
    await new Promise(resolve => setTimeout(resolve, 2000)); // Rate limiting
  }
  
  sendToClient(clientId, 'log', `✅ Research complete`);
  sendToClient(clientId, 'log', `💾 Cached: ${cachedCount}, New: ${researchedCount}`);
  
  if (scores.length > 0) {
    const avg = Math.round(scores.reduce((a, b) => a + b, 0) / scores.length);
    const min = Math.min(...scores);
    const max = Math.max(...scores);
    sendToClient(clientId, 'log', `📊 Scores - Min: ${min}, Max: ${max}, Avg: ${avg}`);
  }
  
  return results;
}

// Main query processor - EXACT SAME ROUTING AS CLI
async function processQuery(query, clientId) {
  const trimmedQuery = query.trim();
  
  try {
    // Viewer: Look into specific apartment
    const aptNumber = parseLookIntoQuery(trimmedQuery);
    if (aptNumber !== null) {
      sendToClient(clientId, 'log', '🔍 Viewer: Apartment Detail View');
      return await lookIntoApartment(aptNumber, clientId);
    }
    
    // Filter 0: Keep Top K
    else if (parseKeepTopKQuery(trimmedQuery) !== null) {
      const k = parseKeepTopKQuery(trimmedQuery);
      sendToClient(clientId, 'log', '🤖 Filter: Keep Top K Apartments');
      return await keepTopK(k, clientId);
    }
    
    // Agent 1: Management Analysis
    else if (isManagementAnalysisQuery(trimmedQuery)) {
      sendToClient(clientId, 'log', '🤖 Agent: Management Analysis');
      return await runManagementAnalysisWeb(clientId);
    }
    
    // Agent 2: Distance Filter
    else if (parseDistanceQuery(trimmedQuery)) {
      sendToClient(clientId, 'log', '🤖 Agent: Distance Filter');
      const result = await filterByDistanceWeb(trimmedQuery, clientId);
      if (result && result.length > 0) {
        const enriched = enrichApartmentsWithMetadata(result);
        sendToClient(clientId, 'apartments', enriched);
      }
      return result;
    }
    
    // Agent 3: Price Filter
    else if (isPriceFilterQuery(trimmedQuery)) {
      sendToClient(clientId, 'log', '🤖 Agent: Price Filter');
      const maxPrice = extractMaxPrice(trimmedQuery);
      const apartments = loadCurrentApartments();
      const filtered = filterByPrice(apartments, maxPrice);
      sendToClient(clientId, 'log', `Filtered: ${filtered.length} apartments under $${maxPrice}`);
      
      // Update index with filtered list
      const indexPath = path.join(CONFIG.outputDir, 'apartments_index.json');
      fs.writeFileSync(indexPath, JSON.stringify(filtered, null, 2));
      
      const enriched = enrichApartmentsWithMetadata(filtered);
      sendToClient(clientId, 'apartments', enriched);
      return filtered;
    }
    
    // Agent 4: AI Research (handles ANY question about loaded apartments)
    else if (isResearchQuery(trimmedQuery)) {
      sendToClient(clientId, 'log', '🤖 Agent: AI Research');
      const result = await runResearchAgentWeb(trimmedQuery, clientId);
      if (result && result.length > 0) {
        const enriched = enrichApartmentsWithMetadata(result);
        sendToClient(clientId, 'apartments', enriched);
      }
      return result;
    }
    
    // Default: Apartment Search & Collection
    else {
      sendToClient(clientId, 'log', '🤖 Agent: Apartment Search & Collection');
      return await findApartments(trimmedQuery, clientId);
    }
    
  } catch (error) {
    sendToClient(clientId, 'error', error.message);
    console.error('Query error:', error);
    throw error;
  }
}

// API Endpoints
app.post('/api/query', async (req, res) => {
  const { query, clientId } = req.body;
  
  try {
    await processQuery(query, clientId);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Server-Sent Events for real-time updates
app.get('/api/stream/:clientId', (req, res) => {
  const clientId = req.params.clientId;
  
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  
  clients.set(clientId, res);
  
  // Send initial connection message
  res.write(`data: ${JSON.stringify({ type: 'connected', data: 'Connected to server' })}\n\n`);
  
  req.on('close', () => {
    clients.delete(clientId);
  });
});

// Serve frontend
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Start server
app.listen(PORT, () => {
  console.log('\n' + '='.repeat(60));
  console.log('🚀 ADREI - AI-Driven Real Estate Intelligence System');
  console.log('='.repeat(60));
  console.log(`\n📡 Server running at: http://localhost:${PORT}`);
  console.log('💬 Intelligent property search & analysis');
  console.log('🏠 Real-time apartment insights with AI-powered agents');
  console.log('\n✨ Advanced multi-agent framework for comprehensive analysis\n');
  console.log('Press Ctrl+C to stop the server\n');
});

