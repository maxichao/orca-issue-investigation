import { defineCheck } from 'orca/testing'
import { showcaseSnapshot, demoAgents } from './showcase'

export default defineCheck({
  gallery: { requests: { 'records.windows': { rows: [] }, 'hub.snapshot': showcaseSnapshot, 'investigation.agents': demoAgents } }
})
