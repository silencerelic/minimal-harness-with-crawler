/**
 * Service Definition for the live agent registry (`ctx.agents`). The registry
 * validates setup, publishes agents, and owns their ordered teardown; the loop
 * supplies the concrete factory.
 * @module @agent-crawler/agent
 */

import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import { HarnessError } from '../error/index.ts'
import type { Agent, AgentFactory, CreateAgentOptions } from './types.ts'

export type { Agent, AgentFactory, CreateAgentOptions } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    agents: AgentRegistry
  }

  interface Events {
    /**
     * Serial notification that an agent was published. Setup work that must
     * finish before queued turns awaits this event.
     * @param agent - the newly live agent.
     * @mode serial
     */
    'agent/created'(agent: Agent): void
  }
}

/** Live agent registry, registered as `ctx.agents`. */
export class AgentRegistry extends Service {
  private factory: AgentFactory | undefined
  private readonly liveAgents = new Map<string, Agent>()

  /**
   * @param ctx - the owning plugin context.
   */
  constructor(ctx: Context) {
    super(ctx, 'agents')
  }

  /**
   * Install the factory the loop uses to build agent handles.
   * @param factory - concrete agent constructor.
   * @returns the disposer that removes the factory.
   */
  setFactory(factory: AgentFactory): () => void {
    if (this.factory) {
      throw new HarnessError('An agent factory is already installed', 'AGENT_DUPLICATE_FACTORY')
    }
    this.factory = factory
    return () => {
      if (this.factory === factory) this.factory = undefined
    }
  }

  /**
   * Create and publish one agent through the registered factory.
   * @param options - session identity and creation metadata.
   * @returns the published agent after `agent/created` settles.
   */
  async create(options: CreateAgentOptions): Promise<Agent> {
    if (!this.factory) {
      throw new HarnessError('No agent factory is installed; mount the agent-loop plugin', 'AGENT_NO_FACTORY')
    }
    const agent = this.factory(options)
    if (this.liveAgents.has(agent.id)) {
      throw new HarnessError(`Agent ${agent.id} is already live`, 'AGENT_DUPLICATE')
    }
    this.liveAgents.set(agent.id, agent)
    try {
      await this.ctx.serial('agent/created', agent)
    } catch (error) {
      this.liveAgents.delete(agent.id)
      throw error
    }
    return agent
  }

  /**
   * Look up a live agent.
   * @param id - agent identity.
   * @returns the agent, or undefined when it is not live.
   */
  get(id: string): Agent | undefined {
    return this.liveAgents.get(id)
  }

  /**
   * List live agents in creation order.
   * @returns the currently published agents.
   */
  list(): readonly Agent[] {
    return [...this.liveAgents.values()]
  }
}

export default AgentRegistry
