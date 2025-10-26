/**
 * API Services Module
 * Handles all external API integrations: Bright Data, Google Gemini AI, Mapbox
 */

import 'dotenv/config';
import fetch from 'node-fetch';
import { GoogleGenerativeAI } from '@google/generative-ai';
import mbxGeocoding from '@mapbox/mapbox-sdk/services/geocoding.js';
import mbxDirections from '@mapbox/mapbox-sdk/services/directions.js';

// ============================================================================
// CONFIGURATION
// ============================================================================

export const CONFIG = {
  brightdata: {
    apiKey: process.env.BRIGHTDATA_API_KEY,
    serpZone: process.env.BRIGHTDATA_SERP_ZONE,
    unlockerZone: process.env.BRIGHTDATA_UNLOCKER_ZONE_ID,
    endpoint: 'https://api.brightdata.com/request'
  },
  gemini: {
    apiKey: process.env.GOOGLE_API_KEY
  },
  mapbox: {
    accessToken: process.env.MAPBOX_ACCESS_TOKEN || 'pk.eyJ1IjoiYW1vbGJoYWxlcmFvIiwiYSI6ImNtaDZmcGN0NTBjMjgycW4xeW13NTY0M2kifQ.GcVglCKxdgNdT1tqs6HDpg'
  },
  outputDir: './apartment_data'
};

// Validate configuration
if (!CONFIG.brightdata.apiKey || !CONFIG.brightdata.serpZone || !CONFIG.brightdata.unlockerZone) {
  console.error('ERROR: Missing Bright Data API keys in .env file');
  process.exit(1);
}

if (!CONFIG.gemini.apiKey) {
  console.error('ERROR: Missing GOOGLE_API_KEY in .env file');
  process.exit(1);
}

// Initialize Gemini AI
const genAI = new GoogleGenerativeAI(CONFIG.gemini.apiKey);
export const model = genAI.getGenerativeModel({ model: "gemini-2.0-flash" });

// Initialize Mapbox clients
export const geocodingClient = mbxGeocoding({ accessToken: CONFIG.mapbox.accessToken });
export const directionsClient = mbxDirections({ accessToken: CONFIG.mapbox.accessToken });

// ============================================================================
// BRIGHT DATA API FUNCTIONS
// ============================================================================

export async function searchGoogle(query, maxResults = 10) {
  console.log(`\n${'='.repeat(60)}`);
  console.log(`[SERP API] Searching Google for: "${query}"`);
  console.log('='.repeat(60));

  const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}&num=${maxResults}&brd_json=1`;

  try {
    const response = await fetch(CONFIG.brightdata.endpoint, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${CONFIG.brightdata.apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        zone: CONFIG.brightdata.serpZone,
        url: searchUrl,
        format: 'raw'
      })
    });

    if (!response.ok) {
      throw new Error(`SERP API returned ${response.status}: ${response.statusText}`);
    }

    const data = await response.json();
    const results = data.organic || [];
    
    console.log(`[SERP API] Found ${results.length} organic results`);
    return results;

  } catch (error) {
    console.error(`[SERP API ERROR] ${error.message}`);
    return [];
  }
}

export async function scrapeUrl(url) {
  console.log(`\n[Web Unlocker] Scraping: ${url}`);

  try {
    const response = await fetch(CONFIG.brightdata.endpoint, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${CONFIG.brightdata.apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        zone: CONFIG.brightdata.unlockerZone,
        url: url,
        format: 'raw'
      }),
      timeout: 60000
    });

    if (!response.ok) {
      throw new Error(`Web Unlocker returned ${response.status}: ${response.statusText}`);
    }

    const html = await response.text();
    console.log(`[Web Unlocker] ✓ Retrieved ${html.length} characters`);
    return html;

  } catch (error) {
    console.error(`[Web Unlocker ERROR] ${error.message}`);
    return null;
  }
}

// ============================================================================
// AI/GEMINI FUNCTIONS
// ============================================================================

/**
 * Stage 1: Quick extraction for basic info only (address, price, URL)
 */
export async function quickExtractListings(html, url) {
  try {
    // SMART TRUNCATION: Remove bloat and limit size for fast Stage 1 processing
    let processedHtml = html;
    
    // Remove scripts, styles, comments (reduces size by ~70%)
    processedHtml = processedHtml.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '');
    processedHtml = processedHtml.replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, '');
    processedHtml = processedHtml.replace(/<!--[\s\S]*?-->/g, '');
    
    // Limit to 300k chars (~75k tokens) for Stage 1
    const maxLength = 300000;
    if (processedHtml.length > maxLength) {
      const bodyStart = processedHtml.indexOf('<body');
      if (bodyStart !== -1 && bodyStart < maxLength) {
        processedHtml = processedHtml.substring(bodyStart, bodyStart + maxLength);
      } else {
        processedHtml = processedHtml.substring(0, maxLength);
      }
    }

    const prompt = `Extract apartment rental listings from this HTML. Return ONLY a JSON array with basic info:
    
[
  {
    "address": "street address with city and state",
    "price": "$X,XXX/month" or "N/A",
    "listing_url": "full URL to individual listing"
  }
]

Rules:
- Extract ONLY actual apartment listings (not navigation links)
- listing_url must be a complete URL (add domain ${url} if relative)
- If no listings found, return []
- Return ONLY the JSON array, no other text

HTML:
${processedHtml}`;

    const result = await model.generateContent(prompt);
    const responseText = result.response.text();
    
    const jsonMatch = responseText.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      const listings = JSON.parse(jsonMatch[0]);
      return Array.isArray(listings) ? listings : [];
    }
    
    return [];
  } catch (error) {
    console.error(`[AI ERROR] Extraction failed: ${error.message}`);
    return [];
  }
}

/**
 * Use Gemini AI to normalize and extract search intent from query
 */
export async function normalizeQuery(userQuery) {
  try {
    const prompt = `You are a search query analyzer for an apartment rental system. Extract the key search parameters from this query.

User query: "${userQuery}"

Extract and return ONLY a JSON object with these fields:
{
  "location": "primary location (city, neighborhood, or landmark)",
  "max_price": number or null,
  "bedrooms": number or null,
  "keywords": ["key", "search", "terms"],
  "intent_summary": "brief summary of what user is looking for"
}

Examples:
- "apartments near UC Berkeley under $2000" → {"location": "UC Berkeley", "max_price": 2000, "bedrooms": null, "keywords": ["apartments", "near", "berkeley"], "intent_summary": "apartments near UC Berkeley under $2000"}
- "2 bedroom housing in San Francisco" → {"location": "San Francisco", "max_price": null, "bedrooms": 2, "keywords": ["bedroom", "housing", "san francisco"], "intent_summary": "2 bedroom housing in San Francisco"}`;

    const result = await model.generateContent(prompt);
    const responseText = result.response.text();
    
    const jsonMatch = responseText.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      return JSON.parse(jsonMatch[0]);
    }
    
    return {
      location: userQuery,
      max_price: null,
      bedrooms: null,
      keywords: userQuery.toLowerCase().split(/\s+/),
      intent_summary: userQuery
    };
  } catch (error) {
    console.error(`[AI ERROR] Query normalization failed:`, error.message);
    return {
      location: userQuery,
      max_price: null,
      bedrooms: null,
      keywords: userQuery.toLowerCase().split(/\s+/),
      intent_summary: userQuery
    };
  }
}

/**
 * Extract detailed apartment information from HTML (bedrooms, amenities, contact, etc.)
 */
export async function extractApartmentDetails(html, address) {
  try {
    // Limit HTML size
    let processedHtml = html;
    const maxLength = 300000;
    if (html.length > maxLength) {
      processedHtml = html.substring(0, maxLength);
    }
    
    const prompt = `Extract detailed apartment information from this HTML listing.

Address: ${address}

HTML Content:
${processedHtml}

Extract and return ONLY a JSON object with these fields:
{
  "details": {
    "bedrooms": "X bed" or number or null,
    "bathrooms": "X bath" or number or null,
    "square_feet": "XXX sq ft" or number or null,
    "deposit": "$X,XXX" or null,
    "lease_length": "12 months" or null,
    "available_date": "YYYY-MM-DD" or null
  },
  "amenities": ["Pool", "Gym", "Parking", ...],
  "utilities": {
    "water": "included" or "tenant pays",
    "electricity": "included" or "tenant pays",
    "internet": "included" or "tenant pays",
    "gas": "included" or "tenant pays"
  },
  "contact": {
    "phone": "(XXX) XXX-XXXX" or null,
    "email": "email@example.com" or null,
    "office_hours": "Mon-Fri 9-5" or null
  },
  "pet_policy": "Pets allowed" or "No pets" or "Cats only" or null,
  "parking": "1 space included" or "Street parking" or null
}

If information is not found, use null or empty array. Extract what's available.`;

    const result = await model.generateContent(prompt);
    const responseText = result.response.text();
    
    const jsonMatch = responseText.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      return JSON.parse(jsonMatch[0]);
    }
    
    // Return empty structure if parsing fails
    return {
      details: {},
      amenities: [],
      utilities: {},
      contact: {},
      pet_policy: null,
      parking: null
    };
  } catch (error) {
    console.error(`[AI ERROR] Detail extraction failed: ${error.message}`);
    return {
      details: {},
      amenities: [],
      utilities: {},
      contact: {},
      pet_policy: null,
      parking: null
    };
  }
}

/**
 * Extract management/property company name from HTML
 */
export async function extractManagementName(html, address) {
  try {
    // Limit to 300k for management extraction
    let processedHtml = html;
    const maxLength = 300000;
    if (html.length > maxLength) {
      processedHtml = html.substring(0, maxLength);
    }
    
    const prompt = `Extract the property management company name from this apartment listing HTML.

Address: ${address}

HTML content:
${processedHtml}

Return ONLY a JSON object:
{
  "management_name": "Company Name" or "Unknown",
  "confidence": "high" or "medium" or "low"
}

If you can't find a clear management company name, return "Unknown".`;

    const result = await model.generateContent(prompt);
    const responseText = result.response.text();
    
    const jsonMatch = responseText.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const data = JSON.parse(jsonMatch[0]);
      return data.management_name || 'Unknown';
    }
    
    return 'Unknown';
  } catch (error) {
    console.error(`[AI ERROR] Management extraction failed:`, error.message);
    return 'Unknown';
  }
}

/**
 * Comprehensive AI-powered management analysis and scoring
 * Researches and analyzes property management reputation
 */
export async function analyzeManagement(managementName, address, html) {
  try {
    console.log(`\n[AI Agent] Analyzing management: "${managementName}"`);
    
    // Limit to 300k for management analysis
    let processedHtml = html;
    const maxLength = 300000;
    if (html.length > maxLength) {
      processedHtml = html.substring(0, maxLength);
    }
    
    const prompt = `You are a property management research analyst. Conduct a comprehensive analysis of this property management company.

Management Company: ${managementName}
Property Address: ${address}

Available listing data (HTML):
${processedHtml}

Tasks:
1. **Research & Analysis**: Based on the listing data and your knowledge, evaluate this management company on:
   - Reputation and trustworthiness
   - Responsiveness to tenant issues
   - Property maintenance quality
   - Lease terms fairness
   - Communication quality
   - Overall tenant satisfaction

2. **Scoring**: Calculate a management quality score (0-100):
   - 90-100: Excellent - Highly recommended
   - 75-89: Good - Recommended with minor concerns
   - 60-74: Fair - Average, some concerns
   - 40-59: Below Average - Significant concerns
   - 0-39: Poor - Not recommended

3. **Summary**: Provide a brief but informative summary (3-5 sentences).

Return ONLY a JSON object:
{
  "management_name": "${managementName}",
  "score": <number 0-100>,
  "rating": "Excellent|Good|Fair|Below Average|Poor",
  "summary": "brief summary of management quality",
  "strengths": ["strength1", "strength2"],
  "concerns": ["concern1", "concern2"],
  "recommendation": "brief recommendation",
  "data_quality": "high|medium|low"
}

Be objective and base your analysis on available information. If data is limited, indicate "low" data_quality and be conservative with scoring.`;

    const result = await model.generateContent(prompt);
    const responseText = result.response.text();
    
    const jsonMatch = responseText.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const analysis = JSON.parse(jsonMatch[0]);
      console.log(`[AI Agent] ✓ Score: ${analysis.score}/100 (${analysis.rating})`);
      return {
        ...analysis,
        analyzed_at: new Date().toISOString()
      };
    }
    
    // Fallback
    return {
      management_name: managementName,
      score: 50,
      rating: "Unknown",
      summary: "Unable to complete management analysis",
      strengths: [],
      concerns: ["Insufficient data for analysis"],
      recommendation: "Conduct independent research on this property management",
      data_quality: "low",
      analyzed_at: new Date().toISOString()
    };
  } catch (error) {
    console.error(`[AI ERROR] Management analysis failed:`, error.message);
    return {
      management_name: managementName,
      score: 50,
      rating: "Unknown",
      summary: "Analysis failed due to technical error",
      strengths: [],
      concerns: ["Analysis could not be completed"],
      recommendation: "Conduct independent research on this property management",
      data_quality: "low",
      analyzed_at: new Date().toISOString()
    };
  }
}

// ============================================================
// SPECIALIZED RESEARCH AGENTS - MICRO-LOCATION ANALYSIS
// ============================================================

/**
 * Detect which specialized agent to use based on user query
 */
/**
 * Helper: Scrape multiple URLs in parallel
 */
async function scrapeUrlsParallel(urls) {
  const scrapePromises = urls.map(async (url) => {
    try {
      const html = await scrapeUrl(url);
      return { url, html, success: true };
    } catch (error) {
      return { url, html: null, success: false };
    }
  });
  return Promise.all(scrapePromises);
}

export function detectResearchAgent(userQuery) {
  const lowerQuery = userQuery.toLowerCase();
  
  // Security/Safety keywords
  const securityKeywords = ['safe', 'safety', 'secure', 'security', 'crime', 'dangerous', 'theft', 'robbery', 'police', 'lighting'];
  if (securityKeywords.some(kw => lowerQuery.includes(kw))) {
    return 'security';
  }
  
  // Accessibility keywords
  const accessibilityKeywords = ['accessible', 'accessibility', 'wheelchair', 'mobility', 'disabled', 'handicap', 'senior', 'elderly', 'hospital', 'medical', 'healthcare'];
  if (accessibilityKeywords.some(kw => lowerQuery.includes(kw))) {
    return 'accessibility';
  }
  
  // Pet friendliness keywords
  const petKeywords = ['pet', 'dog', 'cat', 'animal', 'vet', 'veterinary'];
  if (petKeywords.some(kw => lowerQuery.includes(kw))) {
    return 'pet_friendliness';
  }
  
  // Lifestyle/Nightlife keywords
  const lifestyleKeywords = ['nightlife', 'bar', 'club', 'entertainment', 'drink', 'party', 'restaurant', 'dining', 'cafe', 'gym', 'fitness', 'shopping'];
  if (lifestyleKeywords.some(kw => lowerQuery.includes(kw))) {
    return 'lifestyle';
  }
  
  // Default to lifestyle for general questions
  return 'lifestyle';
}

/**
 * SECURITY/SAFETY RESEARCH AGENT
 * Searches the web for real crime data, news, reports, and analyzes them
 */
export async function runSecurityResearch(apartmentAddress) {
  console.log(`\n[Security Agent] 🔍 Researching web for: ${apartmentAddress}`);
  
  try {
    // Step 1: Search Google for relevant safety information
    const searchQueries = [
      `"${apartmentAddress}" crime statistics`,
      `"${apartmentAddress}" safety reports`,
      `${apartmentAddress.split(',')[1]} police reports crime data`, // City/neighborhood
      `${apartmentAddress.split(',')[0]} street safety` // Street name
    ];
    
    console.log(`[Security Agent] 🌐 Searching ${searchQueries.length} queries...`);
    
    const allScrapedData = [];
    const sources = [];
    
    // Search and scrape top results
    for (const query of searchQueries) {
      try {
        const serpResults = await searchGoogle(query, 3); // Top 3 results per query
        
        if (serpResults && serpResults.organic && serpResults.organic.length > 0) {
          const urls = serpResults.organic
            .slice(0, 2) // Limit to 2 per query
            .map(r => r.link)
            .filter(url => url && !CONFIG.excludeDomains.some(domain => url.includes(domain)));
          
          // Scrape these URLs
          if (urls.length > 0) {
            console.log(`[Security Agent] 📄 Scraping ${urls.length} pages for: "${query.substring(0, 50)}..."`);
            const htmlResults = await scrapeUrlsParallel(urls);
            
            htmlResults.forEach(result => {
              if (result.success && result.html) {
                // Store up to 250k per page (reasonable for detailed analysis)
                const truncatedHtml = result.html.length > 250000 
                  ? result.html.substring(0, 250000) 
                  : result.html;
                allScrapedData.push({
                  url: result.url,
                  html: truncatedHtml,
                  query: query
                });
                sources.push({ url: result.url, query: query });
              }
            });
          }
        }
      } catch (error) {
        console.log(`[Security Agent] ⚠️  Query failed: ${query.substring(0, 40)}...`);
      }
      
      // Rate limiting
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    
    console.log(`[Security Agent] ✅ Collected ${allScrapedData.length} sources`);
    
    // Step 2: Analyze collected data + use Gemini's web search
    const analysisPrompt = `You are a SECURITY ANALYST with LIVE WEB ACCESS. 

🎯 ADDRESS: ${apartmentAddress}

YOU HAVE TWO DATA SOURCES:
1. **Pre-scraped data** (${allScrapedData.length} pages I already fetched for you - see below)
2. **YOUR OWN WEB SEARCH** - Use your built-in web search to find ADDITIONAL current data

📊 PRE-SCRAPED DATA (showing first 50k chars per page for context):
${allScrapedData.map((data, i) => `
[Source ${i + 1}] "${data.query}"
URL: ${data.url}
Content (${data.html.length} chars total):
${data.html.substring(0, 50000)}
${data.html.length > 50000 ? '...(truncated for analysis efficiency)' : ''}
---
`).join('\n')}

🌐 NOW SEARCH THE WEB YOURSELF:
- Search for current crime reports for ${apartmentAddress}
- Look for recent safety news in ${apartmentAddress.split(',')[1]} near this street
- Find police statistics for this specific area
- Check community forums discussing safety on ${apartmentAddress.split(',')[0]}

ANALYZE BOTH SOURCES (pre-scraped + your own web search) and provide:
1. Crime statistics/patterns
2. Recent safety incidents
3. Police presence/response
4. Community safety feedback
5. Street-specific security features

Return ONLY valid JSON:
{
  "agent_type": "security",
  "overall_score": <0-100 based on REAL DATA>,
  "sub_metrics": {
    "crime_rate": <0-100>,
    "police_presence": <0-100>,
    "community_safety": <0-100>,
    "recent_incidents": <0-100>,
    "safety_infrastructure": <0-100>
  },
  "key_findings": ["Finding 1 with data", "Finding 2 with data", "Finding 3 with data"],
  "positive_aspects": ["Positive from data"],
  "concerns": ["Concern from data"],
  "data_summary": "Summary of what was found in the ${allScrapedData.length} sources",
  "sources_analyzed": ${allScrapedData.length}
}

Base your analysis on the ACTUAL DATA provided, not general knowledge.`;

    const result = await model.generateContent(analysisPrompt);
    const responseText = result.response.text();
    const jsonMatch = responseText.match(/\{[\s\S]*\}/);
    
    if (jsonMatch) {
      const data = JSON.parse(jsonMatch[0]);
      console.log(`[Security Agent] ✓ Overall: ${data.overall_score}/100 (based on ${allScrapedData.length} sources)`);
      Object.entries(data.sub_metrics || {}).forEach(([metric, score]) => {
        console.log(`  - ${metric}: ${score}/100`);
      });
      
      return { 
        ...data, 
        researched_at: new Date().toISOString(), 
        address: apartmentAddress,
        web_sources: sources, // Store URLs that were analyzed
        sources_count: allScrapedData.length
      };
    }
    throw new Error('No JSON in response');
    
  } catch (error) {
    console.error(`[Security Agent] Error: ${error.message}`);
    return {
      agent_type: 'security',
      overall_score: 50,
      sub_metrics: {},
      key_findings: ['Analysis failed - could not gather web data'],
      positive_aspects: [],
      concerns: ['Insufficient data from web research'],
      data_summary: 'Web research failed',
      researched_at: new Date().toISOString(),
      address: apartmentAddress,
      web_sources: [],
      sources_count: 0
    };
  }
}

/**
 * ACCESSIBILITY RESEARCH AGENT
 * Searches web for real data on transit, healthcare, mobility infrastructure
 */
export async function runAccessibilityResearch(apartmentAddress) {
  console.log(`\n[Accessibility Agent] 🔍 Researching web for: ${apartmentAddress}`);
  
  try {
    const searchQueries = [
      `"${apartmentAddress}" public transit access`,
      `"${apartmentAddress}" hospital pharmacy nearby`,
      `${apartmentAddress.split(',')[1]} wheelchair accessibility`, // City
      `"${apartmentAddress.split(',')[0]}" sidewalk conditions` // Street
    ];
    
    console.log(`[Accessibility Agent] 🌐 Searching ${searchQueries.length} queries...`);
    
    const allScrapedData = [];
    const sources = [];
    
    for (const query of searchQueries) {
      try {
        const serpResults = await searchGoogle(query, 3);
        
        if (serpResults && serpResults.organic && serpResults.organic.length > 0) {
          const urls = serpResults.organic
            .slice(0, 2)
            .map(r => r.link)
            .filter(url => url && !CONFIG.excludeDomains.some(domain => url.includes(domain)));
          
          if (urls.length > 0) {
            console.log(`[Accessibility Agent] 📄 Scraping ${urls.length} pages...`);
            const htmlResults = await scrapeUrlsParallel(urls);
            
            htmlResults.forEach(result => {
              if (result.success && result.html) {
                // Store up to 250k per page (reasonable for detailed analysis)
                const truncatedHtml = result.html.length > 250000 
                  ? result.html.substring(0, 250000) 
                  : result.html;
                allScrapedData.push({
                  url: result.url,
                  html: truncatedHtml,
                  query: query
                });
                sources.push({ url: result.url, query: query });
              }
            });
          }
        }
      } catch (error) {
        console.log(`[Accessibility Agent] ⚠️  Query failed`);
      }
      
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    
    console.log(`[Accessibility Agent] ✅ Collected ${allScrapedData.length} sources`);
    
    const analysisPrompt = `You are an ACCESSIBILITY ANALYST with LIVE WEB ACCESS.

🎯 ADDRESS: ${apartmentAddress}

YOU HAVE TWO DATA SOURCES:
1. **Pre-scraped data** (${allScrapedData.length} pages - see below)
2. **YOUR OWN WEB SEARCH** - Use your built-in web search for ADDITIONAL current data

📊 PRE-SCRAPED DATA (showing first 50k chars per page):
${allScrapedData.map((data, i) => `[Source ${i + 1}] ${data.query}\nURL: ${data.url}\nContent (${data.html.length} chars total):\n${data.html.substring(0, 50000)}${data.html.length > 50000 ? '\n...(truncated)' : ''}\n---\n`).join('\n')}

🌐 NOW SEARCH THE WEB YOURSELF:
- Find public transit stops/stations near ${apartmentAddress}
- Search for hospitals, clinics, pharmacies within walking distance
- Look for wheelchair accessibility info for ${apartmentAddress.split(',')[0]}
- Check sidewalk conditions and mobility reviews for this area

ANALYZE BOTH SOURCES (pre-scraped + your web search) for:
1. Public transit access (bus stops, BART, etc.)
2. Healthcare proximity (hospitals, clinics)
3. Sidewalk/wheelchair accessibility
4. Essential services nearby (grocery, pharmacy)
5. Mobility challenges in this area

Return JSON:
{
  "agent_type": "accessibility",
  "overall_score": <0-100>,
  "sub_metrics": {
    "public_transit": <0-100>,
    "healthcare_access": <0-100>,
    "sidewalk_quality": <0-100>,
    "wheelchair_friendly": <0-100>,
    "essential_services": <0-100>
  },
  "key_findings": ["Data-based finding 1", "Data-based finding 2"],
  "positive_aspects": ["Positive from data"],
  "concerns": ["Concern from data"],
  "data_summary": "Summary of ${allScrapedData.length} sources",
  "sources_analyzed": ${allScrapedData.length}
}`;

    const result = await model.generateContent(analysisPrompt);
    const responseText = result.response.text();
    const jsonMatch = responseText.match(/\{[\s\S]*\}/);
    
    if (jsonMatch) {
      const data = JSON.parse(jsonMatch[0]);
      console.log(`[Accessibility Agent] ✓ Overall: ${data.overall_score}/100 (${allScrapedData.length} sources)`);
      Object.entries(data.sub_metrics || {}).forEach(([metric, score]) => {
        console.log(`  - ${metric}: ${score}/100`);
      });
      return { ...data, researched_at: new Date().toISOString(), address: apartmentAddress, web_sources: sources, sources_count: allScrapedData.length };
    }
    throw new Error('No JSON in response');
  } catch (error) {
    console.error(`[Accessibility Agent] Error: ${error.message}`);
    return {
      agent_type: 'accessibility',
      overall_score: 50,
      sub_metrics: {},
      key_findings: ['Web research failed'],
      positive_aspects: [],
      concerns: ['Insufficient data'],
      data_summary: 'Failed',
      researched_at: new Date().toISOString(),
      address: apartmentAddress,
      web_sources: [],
      sources_count: 0
    };
  }
}

/**
 * PET FRIENDLINESS RESEARCH AGENT
 * Searches web for real data on parks, vets, pet stores, pet-friendly venues
 */
export async function runPetFriendlinessResearch(apartmentAddress) {
  console.log(`\n[Pet Friendliness Agent] 🔍 Researching web for: ${apartmentAddress}`);
  
  try {
    const searchQueries = [
      `"${apartmentAddress}" dog park pet friendly`,
      `"${apartmentAddress}" veterinary clinic`,
      `${apartmentAddress.split(',')[1]} pet stores groomers`, // City
      `"${apartmentAddress.split(',')[0]}" dog walking` // Street
    ];
    
    console.log(`[Pet Friendliness Agent] 🌐 Searching ${searchQueries.length} queries...`);
    
    const allScrapedData = [];
    const sources = [];
    
    for (const query of searchQueries) {
      try {
        const serpResults = await searchGoogle(query, 3);
        
        if (serpResults && serpResults.organic && serpResults.organic.length > 0) {
          const urls = serpResults.organic.slice(0, 2).map(r => r.link)
            .filter(url => url && !CONFIG.excludeDomains.some(domain => url.includes(domain)));
          
          if (urls.length > 0) {
            console.log(`[Pet Friendliness Agent] 📄 Scraping ${urls.length} pages...`);
            const htmlResults = await scrapeUrlsParallel(urls);
            htmlResults.forEach(result => {
              if (result.success && result.html) {
                // Store up to 250k per page
                const truncatedHtml = result.html.length > 250000 ? result.html.substring(0, 250000) : result.html;
                allScrapedData.push({ url: result.url, html: truncatedHtml, query: query });
                sources.push({ url: result.url, query: query });
              }
            });
          }
        }
      } catch (error) {
        console.log(`[Pet Friendliness Agent] ⚠️  Query failed`);
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    
    console.log(`[Pet Friendliness Agent] ✅ Collected ${allScrapedData.length} sources`);
    
    const analysisPrompt = `You are a PET AMENITIES ANALYST with LIVE WEB ACCESS.

🎯 ADDRESS: ${apartmentAddress}

YOU HAVE TWO DATA SOURCES:
1. **Pre-scraped data** (${allScrapedData.length} pages - see below)
2. **YOUR OWN WEB SEARCH** - Use your built-in web search for ADDITIONAL current data

📊 PRE-SCRAPED DATA:
${allScrapedData.map((data, i) => `[${i + 1}] ${data.query}\n${data.url}\nFULL CONTENT:\n${data.html}\n---\n`).join('\n')}

🌐 NOW SEARCH THE WEB YOURSELF:
- Find dog parks and off-leash areas near ${apartmentAddress}
- Search for veterinary clinics within walking distance
- Look for pet stores, groomers near ${apartmentAddress.split(',')[0]}
- Check pet-friendly cafes and restaurants in this area
- Find reviews of pet walking on ${apartmentAddress.split(',')[0]}

ANALYZE BOTH SOURCES (pre-scraped + your web search) for:
1. Dog parks and green spaces nearby
2. Veterinary services access
3. Pet supply stores and groomers
4. Walking quality for pets
5. Pet-friendly venues and amenities

Return JSON:
{
  "agent_type": "pet_friendliness",
  "overall_score": <0-100>,
  "sub_metrics": {
    "park_proximity": <0-100>,
    "veterinary_access": <0-100>,
    "pet_stores": <0-100>,
    "walking_quality": <0-100>,
    "pet_amenities": <0-100>
  },
  "key_findings": ["Data finding 1", "Data finding 2"],
  "positive_aspects": ["Positive"],
  "concerns": ["Concern"],
  "data_summary": "Summary",
  "sources_analyzed": ${allScrapedData.length}
}`;

    const result = await model.generateContent(analysisPrompt);
    const responseText = result.response.text();
    const jsonMatch = responseText.match(/\{[\s\S]*\}/);
    
    if (jsonMatch) {
      const data = JSON.parse(jsonMatch[0]);
      console.log(`[Pet Friendliness Agent] ✓ Overall: ${data.overall_score}/100 (${allScrapedData.length} sources)`);
      Object.entries(data.sub_metrics || {}).forEach(([metric, score]) => {
        console.log(`  - ${metric}: ${score}/100`);
      });
      return { ...data, researched_at: new Date().toISOString(), address: apartmentAddress, web_sources: sources, sources_count: allScrapedData.length };
    }
    throw new Error('No JSON in response');
  } catch (error) {
    console.error(`[Pet Friendliness Agent] Error: ${error.message}`);
    return {
      agent_type: 'pet_friendliness',
      overall_score: 50,
      sub_metrics: {},
      key_findings: ['Web research failed'],
      positive_aspects: [],
      concerns: ['Insufficient data'],
      data_summary: 'Failed',
      researched_at: new Date().toISOString(),
      address: apartmentAddress,
      web_sources: [],
      sources_count: 0
    };
  }
}

/**
 * LIFESTYLE/NIGHTLIFE RESEARCH AGENT
 * Searches web for real data on dining, nightlife, entertainment, shopping, fitness
 */
export async function runLifestyleResearch(apartmentAddress) {
  console.log(`\n[Lifestyle Agent] 🔍 Researching web for: ${apartmentAddress}`);
  
  try {
    const searchQueries = [
      `"${apartmentAddress}" restaurants dining`,
      `"${apartmentAddress}" nightlife bars entertainment`,
      `${apartmentAddress.split(',')[1]} gyms fitness centers`, // City
      `"${apartmentAddress.split(',')[0]}" shopping retail` // Street
    ];
    
    console.log(`[Lifestyle Agent] 🌐 Searching ${searchQueries.length} queries...`);
    
    const allScrapedData = [];
    const sources = [];
    
    for (const query of searchQueries) {
      try {
        const serpResults = await searchGoogle(query, 3);
        
        if (serpResults && serpResults.organic && serpResults.organic.length > 0) {
          const urls = serpResults.organic.slice(0, 2).map(r => r.link)
            .filter(url => url && !CONFIG.excludeDomains.some(domain => url.includes(domain)));
          
          if (urls.length > 0) {
            console.log(`[Lifestyle Agent] 📄 Scraping ${urls.length} pages...`);
            const htmlResults = await scrapeUrlsParallel(urls);
            htmlResults.forEach(result => {
              if (result.success && result.html) {
                // Store up to 250k per page
                const truncatedHtml = result.html.length > 250000 ? result.html.substring(0, 250000) : result.html;
                allScrapedData.push({ url: result.url, html: truncatedHtml, query: query });
                sources.push({ url: result.url, query: query });
              }
            });
          }
        }
      } catch (error) {
        console.log(`[Lifestyle Agent] ⚠️  Query failed`);
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    
    console.log(`[Lifestyle Agent] ✅ Collected ${allScrapedData.length} sources`);
    
    const analysisPrompt = `You are a LIFESTYLE & AMENITIES ANALYST with LIVE WEB ACCESS.

🎯 ADDRESS: ${apartmentAddress}

YOU HAVE TWO DATA SOURCES:
1. **Pre-scraped data** (${allScrapedData.length} pages - see below)
2. **YOUR OWN WEB SEARCH** - Use your built-in web search for ADDITIONAL current data

📊 PRE-SCRAPED DATA:
${allScrapedData.map((data, i) => `[${i + 1}] ${data.query}\n${data.url}\nFULL CONTENT:\n${data.html}\n---\n`).join('\n')}

🌐 NOW SEARCH THE WEB YOURSELF:
- Find restaurants, cafes, dining options on ${apartmentAddress.split(',')[0]}
- Search for bars, nightlife, entertainment near ${apartmentAddress}
- Look for gyms, fitness centers within walking distance
- Check shopping, retail stores in this area
- Find cultural venues (theaters, galleries, music) nearby

ANALYZE BOTH SOURCES (pre-scraped + your web search) for:
1. Dining diversity and quality
2. Nightlife and entertainment options
3. Shopping and retail access
4. Fitness and wellness facilities
5. Cultural venues and activities

Return JSON:
{
  "agent_type": "lifestyle",
  "overall_score": <0-100>,
  "sub_metrics": {
    "dining_options": <0-100>,
    "nightlife": <0-100>,
    "entertainment": <0-100>,
    "shopping": <0-100>,
    "fitness_access": <0-100>
  },
  "key_findings": ["Data finding 1", "Data finding 2"],
  "positive_aspects": ["Positive"],
  "concerns": ["Concern"],
  "data_summary": "Summary",
  "sources_analyzed": ${allScrapedData.length}
}`;

    const result = await model.generateContent(analysisPrompt);
    const responseText = result.response.text();
    const jsonMatch = responseText.match(/\{[\s\S]*\}/);
    
    if (jsonMatch) {
      const data = JSON.parse(jsonMatch[0]);
      console.log(`[Lifestyle Agent] ✓ Overall: ${data.overall_score}/100 (${allScrapedData.length} sources)`);
      Object.entries(data.sub_metrics || {}).forEach(([metric, score]) => {
        console.log(`  - ${metric}: ${score}/100`);
      });
      return { ...data, researched_at: new Date().toISOString(), address: apartmentAddress, web_sources: sources, sources_count: allScrapedData.length };
    }
    throw new Error('No JSON in response');
  } catch (error) {
    console.error(`[Lifestyle Agent] Error: ${error.message}`);
    return {
      agent_type: 'lifestyle',
      overall_score: 50,
      sub_metrics: {},
      key_findings: ['Web research failed'],
      positive_aspects: [],
      concerns: ['Insufficient data'],
      data_summary: 'Failed',
      researched_at: new Date().toISOString(),
      address: apartmentAddress,
      web_sources: [],
      sources_count: 0
    };
  }
}

/**
 * Use Gemini AI to check if two queries are similar
 */
export async function areQueriesSimilar(newQuery, cachedQuery, newNormalized, cachedNormalized) {
  try {
    const prompt = `You are comparing two apartment search queries to determine if they're asking for the same thing.

Query 1 (new): "${newQuery}"
Normalized 1: ${JSON.stringify(newNormalized)}

Query 2 (cached): "${cachedQuery}"
Normalized 2: ${JSON.stringify(cachedNormalized)}

Determine if these queries are searching for the SAME apartments (similar location, similar price range, similar requirements).

Consider them SIMILAR if:
- Same general location (e.g., "UC Berkeley" and "near Berkeley campus" are similar)
- Similar or compatible price ranges (e.g., "under $2000" and "under $2500" are reasonably similar)
- Similar bedroom requirements (or both unspecified)

Return ONLY a JSON object:
{
  "similar": true or false,
  "confidence": "high" or "medium" or "low",
  "reason": "brief explanation"
}`;

    const result = await model.generateContent(prompt);
    const responseText = result.response.text();
    
    const jsonMatch = responseText.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const comparison = JSON.parse(jsonMatch[0]);
      return comparison.similar && (comparison.confidence === 'high' || comparison.confidence === 'medium');
    }
    
    return false;
  } catch (error) {
    console.error(`[AI ERROR] Query comparison failed:`, error.message);
    return false;
  }
}

/**
 * Use Gemini AI to interpret and correct the location query
 */
export async function interpretLocationWithAI(userLocation, apartmentContext = null) {
  try {
    console.log(`[AI] Interpreting location: "${userLocation}"`);
    
    let contextInfo = '';
    if (apartmentContext && apartmentContext.length > 0) {
      const cities = [...new Set(apartmentContext.map(apt => {
        const match = apt.address.match(/,\s*([^,]+),\s*([A-Z]{2})/);
        return match ? `${match[1]}, ${match[2]}` : null;
      }).filter(Boolean))];
      contextInfo = `\n\nContext: The apartments are located in: ${cities.slice(0, 3).join(', ')}`;
    }

    const prompt = `You are a location interpreter for an apartment search system. Your job is to interpret and correct location queries.

User's location query: "${userLocation}"${contextInfo}

Tasks:
1. Correct any spelling mistakes
2. Expand abbreviations (e.g., "UC" → "University of California")
3. Add specificity if needed (e.g., add state/country if ambiguous)
4. If the location is a university or landmark, provide its full official name
5. Ensure the location is in the same general area as the apartment context (if provided)

Return ONLY a JSON object with this structure:
{
  "corrected_location": "Full, corrected location name with city and state",
  "confidence": "high|medium|low",
  "explanation": "Brief explanation of any corrections made"
}

Examples:
- "UC Berkley" → {"corrected_location": "University of California Berkeley, Berkeley, California", "confidence": "high", "explanation": "Corrected spelling from 'Berkley' to 'Berkeley'"}
- "chico state" → {"corrected_location": "California State University Chico, Chico, California", "confidence": "high", "explanation": "Expanded 'chico state' to official name"}
- "MIT" → {"corrected_location": "Massachusetts Institute of Technology, Cambridge, Massachusetts", "confidence": "high", "explanation": "Expanded MIT abbreviation"}`;

    const result = await model.generateContent(prompt);
    const responseText = result.response.text();
    
    const jsonMatch = responseText.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const interpretation = JSON.parse(jsonMatch[0]);
      console.log(`[AI] ✓ Corrected: "${interpretation.corrected_location}"`);
      if (interpretation.explanation) {
        console.log(`[AI] 📝 ${interpretation.explanation}`);
      }
      return interpretation;
    }
    
    return {
      corrected_location: userLocation,
      confidence: 'low',
      explanation: 'Could not interpret location'
    };
  } catch (error) {
    console.error(`[AI ERROR] Location interpretation failed:`, error.message);
    return {
      corrected_location: userLocation,
      confidence: 'low',
      explanation: 'AI interpretation failed, using original query'
    };
  }
}

// ============================================================================
// MAPBOX FUNCTIONS
// ============================================================================

/**
 * Geocode an address to get coordinates
 */
export async function geocodeAddress(address, verbose = true) {
  try {
    if (verbose) console.log(`  🔍 Geocoding: ${address}`);
    const response = await geocodingClient
      .forwardGeocode({
        query: address,
        limit: 1
      })
      .send();

    if (response && response.body && response.body.features && response.body.features.length > 0) {
      const feature = response.body.features[0];
      const [lon, lat] = feature.center;
      if (verbose) console.log(`  ✓ Found: ${feature.place_name}`);
      return { lat, lon, placeName: feature.place_name };
    }
    
    if (verbose) console.log(`  ✗ Could not geocode: ${address}`);
    return null;
  } catch (error) {
    console.error(`  ❌ Geocoding failed for ${address}:`, error.message);
    return null;
  }
}

/**
 * Calculate straight-line distance between two coordinates (Haversine formula)
 */
export function calculateStraightLineDistance(lat1, lon1, lat2, lon2) {
  const R = 6371e3; // Earth's radius in meters
  const φ1 = lat1 * Math.PI / 180;
  const φ2 = lat2 * Math.PI / 180;
  const Δφ = (lat2 - lat1) * Math.PI / 180;
  const Δλ = (lon2 - lon1) * Math.PI / 180;

  const a = Math.sin(Δφ/2) * Math.sin(Δφ/2) +
            Math.cos(φ1) * Math.cos(φ2) *
            Math.sin(Δλ/2) * Math.sin(Δλ/2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));

  return R * c; // Distance in meters
}

/**
 * Calculate walking distance between two coordinates using Mapbox Directions API
 * Falls back to straight-line distance if route calculation fails
 */
export async function calculateDistance(fromCoords, toCoords) {
  try {
    const response = await directionsClient
      .getDirections({
        profile: 'walking',
        waypoints: [
          { coordinates: [fromCoords.lon, fromCoords.lat] },
          { coordinates: [toCoords.lon, toCoords.lat] }
        ]
      })
      .send();

    if (response && response.body && response.body.routes && response.body.routes.length > 0) {
      const route = response.body.routes[0];
      const distanceMeters = route.distance;
      const distanceMiles = distanceMeters * 0.000621371;
      const durationMinutes = Math.round(route.duration / 60);
      
      return {
        distanceMeters,
        distanceMiles,
        durationMinutes,
        distanceFormatted: distanceMiles < 1 
          ? `${Math.round(distanceMeters)} meters` 
          : `${distanceMiles.toFixed(2)} miles`,
        durationFormatted: `${durationMinutes} min walk`,
        method: 'walking_route'
      };
    }
    
    return null;
  } catch (error) {
    // Fallback to straight-line distance if routing fails
    console.log(`  ⚠️  Route calculation failed, using straight-line distance`);
    
    const distanceMeters = calculateStraightLineDistance(
      fromCoords.lat, fromCoords.lon,
      toCoords.lat, toCoords.lon
    );
    const distanceMiles = distanceMeters * 0.000621371;
    const durationMinutes = Math.round(distanceMiles * 20); // Rough estimate: 20 min per mile
    
    return {
      distanceMeters,
      distanceMiles,
      durationMinutes,
      distanceFormatted: distanceMiles < 1 
        ? `${Math.round(distanceMeters)} meters (straight-line)` 
        : `${distanceMiles.toFixed(2)} miles (straight-line)`,
      durationFormatted: `~${durationMinutes} min walk (estimated)`,
      method: 'straight_line'
    };
  }
}

