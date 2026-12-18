import { defineCheck } from 'orca/testing'
import { showcaseSnapshot, demoAgents } from './showcase'

export default defineCheck({
  gallery: { requests: { 'hub.snapshot': showcaseSnapshot, 'investigation.agents': demoAgents } }
})
