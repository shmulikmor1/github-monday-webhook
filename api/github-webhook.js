// Vercel Serverless Function: GitHub Webhook → monday.com Integration
// Deploy this file as: api/github-webhook.js

const MONDAY_API_URL = 'https://api.monday.com/v2';
const MONDAY_API_TOKEN = process.env.MONDAY_API_TOKEN;

const BOARD_ID = 5096015203;

const COLUMN_IDS = {
  author: 'text_mm34jwb5',
  filesChanged: 'numeric_mm34yd4s',
  eventType: 'text_mm34sgew',
  tags: 'tag_mm34fs41'
};

const TAG_IDS = {
  PR_OPEN: 6039306,
  MERGED: 6039305,
  CLOSED_NOT_MERGED: 6039304
};

async function mondayApiCall(query, variables = {}) {
  const response = await fetch(MONDAY_API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': MONDAY_API_TOKEN,
      'API-Version': '2024-10'
    },
    body: JSON.stringify({ query, variables })
  });

  const result = await response.json();
  
  if (result.errors) {
    console.error('monday.com API Error:', JSON.stringify(result.errors, null, 2));
    throw new Error(`monday.com API error: ${result.errors[0].message}`);
  }
  
  return result.data;
}

async function findExistingItem(identifier) {
  const query = `
    query ($boardId: [ID!], $limit: Int) {
      boards(ids: $boardId) {
        items_page(limit: $limit) {
          items {
            id
            name
          }
        }
      }
    }
  `;

  const data = await mondayApiCall(query, {
    boardId: [BOARD_ID],
    limit: 500
  });

  const items = data.boards[0]?.items_page?.items || [];
  return items.find(item => item.name === identifier);
}

async function updateMondayItem(itemId, columnValues) {
  const mutation = `
    mutation ($boardId: ID!, $itemId: ID!, $columnValues: JSON!) {
      change_multiple_column_values(
        board_id: $boardId,
        item_id: $itemId,
        column_values: $columnValues
      ) {
        id
        name
      }
    }
  `;

  return await mondayApiCall(mutation, {
    boardId: BOARD_ID,
    itemId: itemId,
    columnValues: JSON.stringify(columnValues)
  });
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  if (!MONDAY_API_TOKEN) {
    console.error('MONDAY_API_TOKEN environment variable not set');
    return res.status(500).json({ error: 'Server configuration error' });
  }

  try {
    const payload = req.body;
    const eventType = req.headers['x-github-event'];

    console.log(`Received GitHub event: ${eventType}`);

    if (payload.sender?.type === 'Bot' || payload.sender?.login?.includes('[bot]')) {
      console.log('Ignoring bot-triggered event to prevent loops');
      return res.status(200).json({ message: 'Bot event ignored' });
    }

    let itemName, columnValues, existingItem;

    if (eventType === 'push') {
      const commits = payload.commits || [];
      const results = [];
      
      for (const commit of commits) {
        const sha = commit.id.substring(0, 7);
        const author = commit.author?.username || commit.author?.name || 'Unknown';
        const filesChanged = commit.added.length + commit.modified.length + commit.removed.length;

        itemName = sha;
        columnValues = {
          [COLUMN_IDS.author]: author,
          [COLUMN_IDS.filesChanged]: filesChanged,
          [COLUMN_IDS.eventType]: 'push'
        };

        existingItem = await findExistingItem(itemName);

        if (existingItem) {
          console.log(`Commit ${sha} found, updating...`);
          await updateMondayItem(existingItem.id, columnValues);
          results.push({ sha, status: 'updated' });
        } else {
          console.log(`Commit ${sha} not found, skipping...`);
          results.push({ sha, status: 'no_match' });
        }
      }

      return res.status(200).json({ 
        message: `Processed ${commits.length} commit(s)`,
        results
      });
    }

    if (eventType === 'pull_request') {
      const action = payload.action;
      const pr = payload.pull_request;
      const prNumber = pr.number;
      const prTitle = `PR #${prNumber}: ${pr.title}`;
      const author = pr.user?.login || 'Unknown';
      const filesChanged = pr.changed_files || 0;

      let tagId = null;
      if (action === 'opened' || action === 'reopened' || action === 'synchronize') {
        tagId = TAG_IDS.PR_OPEN;
      } else if (action === 'closed' && pr.merged) {
        tagId = TAG_IDS.MERGED;
      } else if (action === 'closed' && !pr.merged) {
        tagId = TAG_IDS.CLOSED_NOT_MERGED;
      }

      itemName = prTitle;
      columnValues = {
        [COLUMN_IDS.author]: author,
        [COLUMN_IDS.filesChanged]: filesChanged,
        [COLUMN_IDS.eventType]: 'pull_request'
      };

      if (tagId) {
        columnValues[COLUMN_IDS.tags] = { tag_ids: [tagId] };
      }

      existingItem = await findExistingItem(prTitle);

      if (existingItem) {
        console.log(`PR #${prNumber} found, updating...`);
        await updateMondayItem(existingItem.id, columnValues);
        
        return res.status(200).json({ 
          status: 'updated',
          message: `Updated PR #${prNumber} (${action})`,
          prNumber,
          action,
          tag: tagId ? Object.keys(TAG_IDS).find(key => TAG_IDS[key] === tagId) : 'none'
        });
      } else {
        console.log(`PR #${prNumber} not found, skipping...`);
        
        return res.status(200).json({
          status: 'no_match',
          message: `No existing item found for PR #${prNumber}`,
          prNumber,
          action
        });
      }
    }

    return res.status(200).json({ message: `Event type '${eventType}' not handled` });

  } catch (error) {
    console.error('Error processing webhook:', error);
    return res.status(500).json({ 
      error: 'Internal server error',
      details: error.message 
    });
  }
}