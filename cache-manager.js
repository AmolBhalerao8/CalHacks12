/**
 * Cache Manager Module
 * Handles data storage, caching, and file management
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { CONFIG } from './api-services.js';
import { normalizeQuery, areQueriesSimilar } from './api-services.js';

// Create output directory if it doesn't exist
if (!fs.existsSync(CONFIG.outputDir)) {
  fs.mkdirSync(CONFIG.outputDir, { recursive: true });
}

// ============================================================================
// UNIQUE ID GENERATION
// ============================================================================

/**
 * Generate a unique, deterministic ID for an apartment based on its URL
 * This allows consistent identification across different data sources
 */
export function generateApartmentId(url) {
  const hash = crypto.createHash('sha256').update(url).digest('hex');
  return `apt_${hash.substring(0, 12)}`;
}

// ============================================================================
// URL CACHE MANAGEMENT
// ============================================================================

/**
 * Load cache of previously scraped URLs from metadata files
 */
export function loadScrapedURLsCache() {
  const cache = new Map();
  
  if (!fs.existsSync(CONFIG.outputDir)) {
    return cache;
  }

  const files = fs.readdirSync(CONFIG.outputDir);
  const metadataFiles = files.filter(f => f.endsWith('.json') && !f.includes('index') && !f.includes('cache') && !f.includes('distance'));

  metadataFiles.forEach(file => {
    try {
      const metadata = JSON.parse(fs.readFileSync(path.join(CONFIG.outputDir, file), 'utf8'));
      if (metadata.listing_url) {
        cache.set(metadata.listing_url, {
          apartmentId: metadata.apartment_id || file.replace('.json', ''),
          htmlFile: file.replace('.json', '.html'),
          metadataFile: file,
          scrapedAt: metadata.scraped_at
        });
      }
    } catch (error) {
      // Skip invalid files
    }
  });

  return cache;
}

/**
 * Check if a URL has already been scraped
 */
export function isAlreadyScraped(url, cache) {
  return cache.has(url);
}

// ============================================================================
// FILE STORAGE
// ============================================================================

/**
 * Save raw HTML and metadata for an apartment
 */
export function saveRawHTML(html, listing, index) {
  const apartmentId = generateApartmentId(listing.listing_url);
  
  const htmlFilename = `${apartmentId}.html`;
  const metadataFilename = `${apartmentId}.json`;
  
  const htmlPath = path.join(CONFIG.outputDir, htmlFilename);
  const metadataPath = path.join(CONFIG.outputDir, metadataFilename);
  
  // Save raw HTML
  fs.writeFileSync(htmlPath, html, 'utf8');
  
  // Save metadata
  const metadata = {
    apartment_id: apartmentId,
    address: listing.address || 'N/A',
    price: listing.price || 'N/A',
    listing_url: listing.listing_url || 'N/A',
    scraped_at: new Date().toISOString(),
    html_file: htmlFilename,
    html_size_bytes: html.length
  };
  fs.writeFileSync(metadataPath, JSON.stringify(metadata, null, 2));
  
  console.log(`[Storage] ✅ Saved HTML: ${htmlFilename}`);
  console.log(`[Storage] ✅ Saved metadata: ${metadataFilename}`);
  console.log(`[Storage] 🆔 Apartment ID: ${apartmentId}`);
  
  return { htmlPath, metadataPath, apartmentId };
}

/**
 * Load HTML content for an apartment
 */
export function loadApartmentHTML(apartmentId) {
  const htmlPath = path.join(CONFIG.outputDir, `${apartmentId}.html`);
  
  if (fs.existsSync(htmlPath)) {
    try {
      return fs.readFileSync(htmlPath, 'utf8');
    } catch (error) {
      return null;
    }
  }
  return null;
}

/**
 * Updates the master index file with all apartments
 */
export function updateMasterIndex(apartments) {
  const indexPath = path.join(CONFIG.outputDir, 'apartments_index.json');
  
  let existingIndex = [];
  
  if (fs.existsSync(indexPath)) {
    try {
      existingIndex = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    } catch (error) {
      console.log('[Index] Creating new index file');
    }
  }
  
  const indexMap = new Map(existingIndex.map(apt => [apt.apartment_id, apt]));
  
  apartments.forEach(apt => {
    indexMap.set(apt.apartment_id, {
      apartment_id: apt.apartment_id,
      address: apt.address,
      price: apt.price,
      listing_url: apt.listing_url,
      last_updated: new Date().toISOString()
    });
  });
  
  const updatedIndex = Array.from(indexMap.values())
    .sort((a, b) => new Date(b.last_updated) - new Date(a.last_updated));
  
  fs.writeFileSync(indexPath, JSON.stringify(updatedIndex, null, 2));
  console.log(`\n[Index] ✅ Updated master index: ${updatedIndex.length} total apartments`);
  console.log(`[Index] 📄 File: apartments_index.json`);
}

// ============================================================================
// INTELLIGENT QUERY CACHING
// ============================================================================

/**
 * Load query cache from disk
 */
export function loadQueryCache() {
  const cachePath = path.join(CONFIG.outputDir, 'query_cache.json');
  if (fs.existsSync(cachePath)) {
    try {
      const cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      return cache.queries || [];
    } catch (error) {
      console.log('[Query Cache] Creating new cache file');
      return [];
    }
  }
  return [];
}

/**
 * Save query to cache
 */
export function saveQueryToCache(queryData) {
  const cachePath = path.join(CONFIG.outputDir, 'query_cache.json');
  const cache = loadQueryCache();
  
  cache.push(queryData);
  
  fs.writeFileSync(cachePath, JSON.stringify({ queries: cache }, null, 2));
  console.log(`[Query Cache] Saved query cache`);
}

/**
 * Check if we have cached results for a similar query
 */
export async function checkQueryCache(userQuery) {
  console.log('\n[Query Cache] Checking for similar previous searches...');
  
  const cache = loadQueryCache();
  if (cache.length === 0) {
    console.log('[Query Cache] No previous queries found');
    return null;
  }

  console.log(`[Query Cache] Found ${cache.length} previous queries`);
  
  console.log('[AI] Analyzing your query...');
  const newNormalized = await normalizeQuery(userQuery);
  console.log(`[AI] Intent: ${newNormalized.intent_summary}`);

  for (let i = cache.length - 1; i >= 0; i--) {
    const cachedQuery = cache[i];
    
    if (newNormalized.location && cachedQuery.normalized.location) {
      const locationMatch = 
        newNormalized.location.toLowerCase().includes(cachedQuery.normalized.location.toLowerCase()) ||
        cachedQuery.normalized.location.toLowerCase().includes(newNormalized.location.toLowerCase());
      
      if (!locationMatch) {
        continue;
      }
    }

    console.log(`[AI] Comparing with: "${cachedQuery.original_query}"`);
    const similar = await areQueriesSimilar(
      userQuery, 
      cachedQuery.original_query,
      newNormalized,
      cachedQuery.normalized
    );

    if (similar) {
      console.log(`\n✅ FOUND SIMILAR QUERY!`);
      console.log(`   Original: "${cachedQuery.original_query}"`);
      console.log(`   Date: ${new Date(cachedQuery.timestamp).toLocaleString()}`);
      console.log(`   Apartments found: ${cachedQuery.apartment_ids.length}`);
      return cachedQuery;
    }
  }

  console.log('[Query Cache] No similar queries found - will perform new search');
  return null;
}

/**
 * Load apartments from cache by IDs
 */
export function loadApartmentsByIds(apartmentIds) {
  const apartments = [];
  
  for (const aptId of apartmentIds) {
    const metadataPath = path.join(CONFIG.outputDir, `${aptId}.json`);
    
    if (fs.existsSync(metadataPath)) {
      try {
        const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
        apartments.push({
          apartment_id: aptId,
          address: metadata.address,
          price: metadata.price,
          listing_url: metadata.listing_url,
          htmlFile: path.join(CONFIG.outputDir, `${aptId}.html`),
          metadataFile: metadataPath,
          fromCache: true
        });
      } catch (error) {
        console.log(`[Warning] Could not load apartment ${aptId}`);
      }
    }
  }
  
  return apartments;
}

/**
 * Save specialized agent research results
 * Stores overall score, sub-metrics, key findings, and detailed analysis
 */
export function saveAgentResearch(apartmentId, agentType, researchData) {
  const metadataPath = path.join(CONFIG.outputDir, `${apartmentId}.json`);
  
  if (fs.existsSync(metadataPath)) {
    try {
      const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
      
      // Create research_agents object if it doesn't exist
      if (!metadata.research_agents) {
        metadata.research_agents = {};
      }
      
      // Store complete agent analysis WITH WEB SOURCES
      metadata.research_agents[agentType] = {
        overall_score: researchData.overall_score,
        sub_metrics: researchData.sub_metrics || {},
        key_findings: researchData.key_findings || [],
        positive_aspects: researchData.positive_aspects || [],
        concerns: researchData.concerns || [],
        data_summary: researchData.data_summary || '',
        web_sources: researchData.web_sources || [], // URLs that were scraped and analyzed
        sources_count: researchData.sources_count || 0,
        researched_at: researchData.researched_at,
        address: researchData.address
      };
      
      // Also store at top level for easy access (legacy compatibility)
      const scoreKey = `${agentType}_score`;
      metadata[scoreKey] = researchData.overall_score;
      
      fs.writeFileSync(metadataPath, JSON.stringify(metadata, null, 2));
      console.log(`[Storage] ✅ Saved ${agentType} analysis (Overall: ${researchData.overall_score}/100)`);
      console.log(`[Storage] ✅ Stored ${Object.keys(researchData.sub_metrics || {}).length} sub-metrics`);
      return true;
    } catch (error) {
      console.log(`[Warning] Could not save ${agentType} research for ${apartmentId}:`, error.message);
      return false;
    }
  }
  return false;
}

/**
 * Load specialized agent research from metadata
 */
export function loadAgentResearch(apartmentId, agentType) {
  const metadataPath = path.join(CONFIG.outputDir, `${apartmentId}.json`);
  
  if (fs.existsSync(metadataPath)) {
    try {
      const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
      if (metadata.research_agents && metadata.research_agents[agentType]) {
        return metadata.research_agents[agentType];
      }
    } catch (error) {
      return null;
    }
  }
  return null;
}

/**
 * Save/update management analysis in metadata
 */
export function saveManagementAnalysis(apartmentId, analysisData) {
  const metadataPath = path.join(CONFIG.outputDir, `${apartmentId}.json`);
  
  if (fs.existsSync(metadataPath)) {
    try {
      const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
      metadata.management_analysis = analysisData;
      fs.writeFileSync(metadataPath, JSON.stringify(metadata, null, 2));
      console.log(`[Storage] ✅ Saved management analysis (Score: ${analysisData.score}/100)`);
      return true;
    } catch (error) {
      console.log(`[Warning] Could not save management analysis for ${apartmentId}`);
      return false;
    }
  }
  return false;
}

/**
 * Load management analysis from metadata
 */
export function loadManagementAnalysis(apartmentId) {
  const metadataPath = path.join(CONFIG.outputDir, `${apartmentId}.json`);
  
  if (fs.existsSync(metadataPath)) {
    try {
      const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
      if (metadata.management_analysis) {
        return metadata.management_analysis;
      }
    } catch (error) {
      return null;
    }
  }
  return null;
}

/**
 * Save/update apartment coordinates in metadata
 */
export function saveApartmentCoordinates(apartmentId, coordinates, placeName) {
  const metadataPath = path.join(CONFIG.outputDir, `${apartmentId}.json`);
  
  if (fs.existsSync(metadataPath)) {
    try {
      const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
      metadata.coordinates = {
        lat: coordinates.lat,
        lon: coordinates.lon,
        place_name: placeName,
        geocoded_at: new Date().toISOString()
      };
      fs.writeFileSync(metadataPath, JSON.stringify(metadata, null, 2));
      return true;
    } catch (error) {
      console.log(`[Warning] Could not save coordinates for ${apartmentId}`);
      return false;
    }
  }
  return false;
}

/**
 * Load apartment coordinates from metadata
 */
export function loadApartmentCoordinates(apartmentId) {
  const metadataPath = path.join(CONFIG.outputDir, `${apartmentId}.json`);
  
  if (fs.existsSync(metadataPath)) {
    try {
      const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
      if (metadata.coordinates && metadata.coordinates.lat && metadata.coordinates.lon) {
        return {
          lat: metadata.coordinates.lat,
          lon: metadata.coordinates.lon,
          placeName: metadata.coordinates.place_name || metadata.address
        };
      }
    } catch (error) {
      return null;
    }
  }
  return null;
}

/**
 * Save distance data for an apartment to a specific target location
 */
export function saveDistanceData(apartmentId, targetLocationKey, distanceData) {
  // Create a unique filename that includes the target location
  const distanceFilename = `${apartmentId}__${targetLocationKey}.json`;
  const distancePath = path.join(CONFIG.outputDir, distanceFilename);
  fs.writeFileSync(distancePath, JSON.stringify(distanceData, null, 2));
  return distanceFilename;
}

/**
 * Load cached distance data for an apartment to a specific target location
 */
export function loadDistanceData(apartmentId, targetLocationKey) {
  const distanceFilename = `${apartmentId}__${targetLocationKey}.json`;
  const distancePath = path.join(CONFIG.outputDir, distanceFilename);
  
  if (fs.existsSync(distancePath)) {
    try {
      const distanceData = JSON.parse(fs.readFileSync(distancePath, 'utf8'));
      return distanceData;
    } catch (error) {
      return null;
    }
  }
  return null;
}

/**
 * Generate a consistent key for a target location
 * This ensures we can match the same location even if worded differently
 */
export function generateLocationKey(locationName) {
  // Normalize: lowercase, remove special chars, keep only alphanumeric
  const normalized = locationName
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/\s+/g, '_')
    .substring(0, 50); // Limit length
  
  // Create a short hash for uniqueness
  const hash = crypto.createHash('sha256').update(locationName.toLowerCase()).digest('hex').substring(0, 8);
  
  return `dist_${hash}`;
}

