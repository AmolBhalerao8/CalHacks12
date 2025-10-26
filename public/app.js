// Frontend JavaScript for Apartment Finder

// Generate unique client ID
const clientId = 'client_' + Math.random().toString(36).substr(2, 9);

// DOM Elements
const chatMessages = document.getElementById('chat-messages');
const chatInput = document.getElementById('chat-input');
const sendBtn = document.getElementById('send-btn');
const apartmentsContainer = document.getElementById('apartments-container');
const statusIndicator = document.getElementById('status-indicator');
const statusText = document.getElementById('status-text');

// State
let isProcessing = false;
let eventSource = null;

// Initialize SSE connection
function initializeSSE() {
    eventSource = new EventSource(`/api/stream/${clientId}`);
    
    eventSource.onopen = () => {
        updateStatus('connected', 'Connected');
        addSystemMessage('✓ Connected to server');
    };
    
    eventSource.onerror = () => {
        updateStatus('disconnected', 'Disconnected');
        addSystemMessage('✗ Connection lost. Retrying...');
        
        // Retry connection
        setTimeout(() => {
            initializeSSE();
        }, 3000);
    };
    
    eventSource.onmessage = (event) => {
        const message = JSON.parse(event.data);
        handleServerMessage(message);
    };
}

// Update status indicator
function updateStatus(status, text) {
    statusIndicator.className = `status-dot ${status}`;
    statusText.textContent = text;
}

// Handle messages from server
function handleServerMessage(message) {
    const { type, data } = message;
    
    switch (type) {
        case 'log':
            addLogMessage(data);
            break;
        case 'error':
            addErrorMessage(data);
            isProcessing = false;
            updateSendButton();
            break;
        case 'apartments':
            displayApartments(data);
            isProcessing = false;
            updateSendButton();
            break;
        case 'apartment_detail':
            displayApartmentDetail(data);
            isProcessing = false;
            updateSendButton();
            break;
        default:
            console.log('Unknown message type:', type, data);
    }
}

// Add messages to chat
function addUserMessage(text) {
    const messageDiv = document.createElement('div');
    messageDiv.className = 'message user-message';
    messageDiv.innerHTML = `<strong>You:</strong> ${escapeHtml(text)}`;
    chatMessages.appendChild(messageDiv);
    scrollToBottom();
}

function addSystemMessage(text) {
    const messageDiv = document.createElement('div');
    messageDiv.className = 'message system-message';
    messageDiv.innerHTML = `<strong>System:</strong> ${escapeHtml(text)}`;
    chatMessages.appendChild(messageDiv);
    scrollToBottom();
}

function addLogMessage(text) {
    const messageDiv = document.createElement('div');
    messageDiv.className = 'message log-message';
    messageDiv.textContent = text;
    chatMessages.appendChild(messageDiv);
    scrollToBottom();
}

function addErrorMessage(text) {
    const messageDiv = document.createElement('div');
    messageDiv.className = 'message error-message';
    messageDiv.innerHTML = `<strong>Error:</strong> ${escapeHtml(text)}`;
    chatMessages.appendChild(messageDiv);
    scrollToBottom();
}

// Scroll chat to bottom
function scrollToBottom() {
    chatMessages.scrollTop = chatMessages.scrollHeight;
}

// Escape HTML to prevent XSS
function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

// Send query to server
async function sendQuery() {
    const query = chatInput.value.trim();
    
    if (!query || isProcessing) return;
    
    // Add user message to chat
    addUserMessage(query);
    chatInput.value = '';
    
    // Update UI
    isProcessing = true;
    updateSendButton();
    addSystemMessage('Processing your query...');
    
    try {
        const response = await fetch('/api/query', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ query, clientId })
        });
        
        if (!response.ok) {
            throw new Error('Server error');
        }
        
        // Results will come through SSE
    } catch (error) {
        addErrorMessage('Failed to send query: ' + error.message);
        isProcessing = false;
        updateSendButton();
    }
}

// Update send button state
function updateSendButton() {
    sendBtn.disabled = isProcessing;
    sendBtn.innerHTML = isProcessing 
        ? '<span class="loading"></span>' 
        : `<span>Send</span>
           <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
               <line x1="22" y1="2" x2="11" y2="13"></line>
               <polygon points="22 2 15 22 11 13 2 9 22 2"></polygon>
           </svg>`;
}

// Display apartments as cards
function displayApartments(apartments) {
    if (!apartments || apartments.length === 0) {
        apartmentsContainer.innerHTML = `
            <div class="welcome-message">
                <h2>No apartments found</h2>
                <p>Try a different query or adjust your filters.</p>
            </div>
        `;
        addSystemMessage('No apartments found');
        return;
    }
    
    apartmentsContainer.innerHTML = '';
    
    apartments.forEach((apt, index) => {
        const card = createApartmentCard(apt, index + 1);
        apartmentsContainer.appendChild(card);
    });
    
    addSystemMessage(`✓ Displaying ${apartments.length} apartment(s)`);
}

// Create apartment card element
function createApartmentCard(apt, number) {
    const card = document.createElement('div');
    card.className = 'apartment-card';
    
    // Load full metadata if available
    const price = apt.price || 'N/A';
    const address = apt.address || 'N/A';
    const listingUrl = apt.listing_url || null;
    
    // Check for additional data
    const details = apt.details || {};
    const amenities = apt.amenities || [];
    const management = apt.management_analysis || null;
    const distance = apt.distance || null;
    const scores = {
        security: apt.security_score,
        accessibility: apt.accessibility_score,
        pet_friendliness: apt.pet_friendliness_score,
        lifestyle: apt.lifestyle_score
    };
    
    // Count available scores
    const availableScores = Object.values(scores).filter(s => s !== null && s !== undefined);
    
    card.innerHTML = `
        <div class="card-header">
            <div class="card-number">Apartment #${number}</div>
            <div class="card-price">${price}</div>
            <div class="card-address">${address}</div>
        </div>
        
        <div class="card-body">
            ${distance ? `
                <div class="card-distance">
                    <i class="fas fa-map-marker-alt"></i>
                    <span class="distance-text">${distance.distanceFormatted} away</span>
                    <span class="distance-time">(${distance.durationFormatted} walk)</span>
                </div>
            ` : ''}
            
            ${details.bedrooms || details.bathrooms || details.square_feet ? `
                <div class="card-info">
                    ${details.bedrooms ? `
                        <div class="info-row">
                            <span class="info-label"><i class="fas fa-bed"></i> Bedrooms</span>
                            <span class="info-value">${details.bedrooms}</span>
                        </div>
                    ` : ''}
                    ${details.bathrooms ? `
                        <div class="info-row">
                            <span class="info-label"><i class="fas fa-bath"></i> Bathrooms</span>
                            <span class="info-value">${details.bathrooms}</span>
                        </div>
                    ` : ''}
                    ${details.square_feet ? `
                        <div class="info-row">
                            <span class="info-label"><i class="fas fa-ruler-combined"></i> Size</span>
                            <span class="info-value">${details.square_feet}</span>
                        </div>
                    ` : ''}
                </div>
            ` : ''}
            
            ${management ? `
                <div class="score-section">
                    <div class="score-header">Management Quality</div>
                    <div class="score-badge large">
                        <i class="fas fa-building"></i>
                        <span class="score-value">${management.score}/100</span>
                    </div>
                    ${management.summary ? `
                        <div class="score-summary">${management.summary.substring(0, 120)}...</div>
                    ` : ''}
                </div>
            ` : ''}
            
            ${availableScores.length > 0 ? `
                <div class="score-section">
                    <div class="score-header">Property Scores</div>
                    <div class="score-grid">
                        ${scores.security ? `
                            <div class="score-item">
                                <div class="score-label"><i class="fas fa-shield-alt"></i> Security</div>
                                <div class="score-badge">${scores.security}/100</div>
                            </div>
                        ` : ''}
                        ${scores.accessibility ? `
                            <div class="score-item">
                                <div class="score-label"><i class="fas fa-wheelchair"></i> Accessibility</div>
                                <div class="score-badge">${scores.accessibility}/100</div>
                            </div>
                        ` : ''}
                        ${scores.pet_friendliness ? `
                            <div class="score-item">
                                <div class="score-label"><i class="fas fa-paw"></i> Pet Friendly</div>
                                <div class="score-badge">${scores.pet_friendliness}/100</div>
                            </div>
                        ` : ''}
                        ${scores.lifestyle ? `
                            <div class="score-item">
                                <div class="score-label"><i class="fas fa-cocktail"></i> Lifestyle</div>
                                <div class="score-badge">${scores.lifestyle}/100</div>
                            </div>
                        ` : ''}
                    </div>
                </div>
            ` : ''}
            
            ${amenities.length > 0 ? `
                <div class="amenities-section">
                    <div class="amenities-header">Amenities</div>
                    <div class="card-badges">
                        ${amenities.slice(0, 5).map(a => `<span class="badge">${a}</span>`).join('')}
                        ${amenities.length > 5 ? `<span class="badge more">+${amenities.length - 5} more</span>` : ''}
                    </div>
                </div>
            ` : ''}
        </div>
        
        <div class="card-footer">
            ${listingUrl && listingUrl !== 'N/A' ? `
                <a href="${listingUrl}" target="_blank" class="view-listing-btn" style="text-decoration: none; display: block;">
                    <button class="view-details-btn" style="background: #333333; margin-bottom: 0.5rem;">
                        <i class="fas fa-external-link-alt"></i> View Original Listing
                    </button>
                </a>
            ` : ''}
            <button class="view-details-btn" onclick="viewApartmentDetails(${number})">
                <i class="fas fa-info-circle"></i> View Full Details
            </button>
        </div>
    `;
    
    return card;
}

// Display detailed apartment view
function displayApartmentDetail(apt) {
    apartmentsContainer.innerHTML = '';
    
    const detailCard = document.createElement('div');
    detailCard.className = 'apartment-card';
    detailCard.style.gridColumn = '1 / -1';
    detailCard.style.maxWidth = '800px';
    detailCard.style.margin = '0 auto';
    
    const listingUrl = apt.listing_url || null;
    const details = apt.details || {};
    const amenities = apt.amenities || [];
    const utilities = apt.utilities || {};
    const contact = apt.contact || {};
    const management = apt.management_analysis || null;
    const researchAgents = apt.research_agents || {};
    
    detailCard.innerHTML = `
        <div class="card-header">
            <div class="card-price">${apt.price || 'N/A'}</div>
            <div class="card-address">${apt.address || 'N/A'}</div>
        </div>
        
        <div class="card-body" style="max-height: none;">
            ${Object.keys(details).length > 0 ? `
                <h3 style="margin-bottom: 1rem; color: #000000; font-size: 1.125rem; font-weight: 600;"><i class="fas fa-home"></i> Apartment Details</h3>
                <div class="card-info">
                    ${Object.entries(details).map(([key, value]) => 
                        value ? `
                            <div class="info-row">
                                <span class="info-label">${key.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase())}</span>
                                <span class="info-value">${value}</span>
                            </div>
                        ` : ''
                    ).join('')}
                </div>
            ` : ''}
            
            ${amenities.length > 0 ? `
                <h3 style="margin: 1.5rem 0 1rem; color: #000000; font-size: 1.125rem; font-weight: 600;"><i class="fas fa-check-circle"></i> Amenities</h3>
                <div class="card-badges">
                    ${amenities.map(a => `<span class="badge">${a}</span>`).join('')}
                </div>
            ` : ''}
            
            ${Object.keys(utilities).length > 0 ? `
                <h3 style="margin: 1.5rem 0 1rem; color: #000000; font-size: 1.125rem; font-weight: 600;"><i class="fas fa-bolt"></i> Utilities</h3>
                <div class="card-info">
                    ${Object.entries(utilities).map(([key, value]) => `
                        <div class="info-row">
                            <span class="info-label">${key.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase())}</span>
                            <span class="info-value">${value}</span>
                        </div>
                    `).join('')}
                </div>
            ` : ''}
            
            ${Object.keys(contact).length > 0 ? `
                <h3 style="margin: 1.5rem 0 1rem; color: #000000; font-size: 1.125rem; font-weight: 600;"><i class="fas fa-phone"></i> Contact Information</h3>
                <div class="card-info">
                    ${Object.entries(contact).map(([key, value]) => 
                        value ? `
                            <div class="info-row">
                                <span class="info-label">${key.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase())}</span>
                                <span class="info-value">${value}</span>
                            </div>
                        ` : ''
                    ).join('')}
                </div>
            ` : ''}
            
            ${management ? `
                <h3 style="margin: 1.5rem 0 1rem; color: #000000; font-size: 1.125rem; font-weight: 600;"><i class="fas fa-building"></i> Management Analysis</h3>
                <div class="card-info">
                    <div class="info-row">
                        <span class="info-label">Company</span>
                        <span class="info-value">${management.management_name}</span>
                    </div>
                    <div class="info-row">
                        <span class="info-label">Quality Score</span>
                        <span class="info-value">${management.score}/100 (${management.rating})</span>
                    </div>
                </div>
                <p style="margin: 1rem 0; line-height: 1.6; color: #6b7280;">${management.summary}</p>
                ${management.strengths && management.strengths.length > 0 ? `
                    <div style="margin: 1rem 0;">
                        <strong style="color: #333333;"><i class="fas fa-check"></i> Strengths:</strong>
                        <ul style="margin: 0.5rem 0; padding-left: 1.5rem; color: #666666;">
                            ${management.strengths.map(s => `<li>${s}</li>`).join('')}
                        </ul>
                    </div>
                ` : ''}
                ${management.concerns && management.concerns.length > 0 ? `
                    <div style="margin: 1rem 0;">
                        <strong style="color: #000000;"><i class="fas fa-exclamation-triangle"></i> Concerns:</strong>
                        <ul style="margin: 0.5rem 0; padding-left: 1.5rem; color: #666666;">
                            ${management.concerns.map(c => `<li>${c}</li>`).join('')}
                        </ul>
                    </div>
                ` : ''}
            ` : ''}
            
            ${Object.keys(researchAgents).length > 0 ? `
                <h3 style="margin: 1.5rem 0 1rem; color: #000000; font-size: 1.125rem; font-weight: 600;"><i class="fas fa-chart-line"></i> Research Scores</h3>
                ${Object.entries(researchAgents).map(([agentType, data]) => {
                    const iconMap = {
                        security: 'fa-shield-alt',
                        accessibility: 'fa-wheelchair',
                        pet_friendliness: 'fa-paw',
                        lifestyle: 'fa-cocktail'
                    };
                    const iconClass = iconMap[agentType] || 'fa-chart-bar';
                    const name = agentType.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
                    
                    return `
                        <div style="margin: 1rem 0; padding: 1.25rem; background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 8px;">
                            <h4 style="color: #000000; margin-bottom: 0.75rem; display: flex; align-items: center; gap: 0.5rem;"><i class="fas ${iconClass}"></i> ${name}: ${data.overall_score}/100</h4>
                            ${data.sub_metrics ? `
                                <div class="card-badges" style="margin: 0.5rem 0;">
                                    ${Object.entries(data.sub_metrics).map(([key, score]) => 
                                        `<span class="badge">${key.replace(/_/g, ' ')}: ${score}/100</span>`
                                    ).join('')}
                                </div>
                            ` : ''}
                        </div>
                    `;
                }).join('')}
            ` : ''}
        </div>
        
        <div class="card-footer">
            ${listingUrl && listingUrl !== 'N/A' ? `
                <a href="${listingUrl}" target="_blank" class="view-listing-btn" style="text-decoration: none; display: block;">
                    <button class="view-details-btn" style="background: #333333; margin-bottom: 0.5rem;">
                        <i class="fas fa-external-link-alt"></i> View Original Listing
                    </button>
                </a>
            ` : ''}
            <button class="view-details-btn" onclick="location.reload()">
                <i class="fas fa-arrow-left"></i> Back to All Apartments
            </button>
        </div>
    `;
    
    apartmentsContainer.appendChild(detailCard);
    addSystemMessage('✓ Displaying detailed view');
}

// Global function to view apartment details
window.viewApartmentDetails = function(number) {
    chatInput.value = `look into apartment ${number}`;
    sendQuery();
};

// Event Listeners
sendBtn.addEventListener('click', sendQuery);

chatInput.addEventListener('keypress', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendQuery();
    }
});

// Initialize
initializeSSE();
addSystemMessage('✓ ADREI initialized - Ready to help you find your perfect rental');
addSystemMessage('→ Try: "apartments for rent near UC Berkeley"');

