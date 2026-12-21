import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { createClient } from '@/lib/supabase/server';
import { canActOnConversation } from '@/lib/tenants/conversation-access';
import {
  isTenantAgent,
  notifyAgentOfAssignment,
  notifyCustomerOfAssignment,
  type AgentNotice,
  type AssignmentNotice,
} from '@/lib/assignment/assignment-server';

/**
 * POST /api/conversations/[id]/assign   { agent_id: string | null }
 *
 * Assigns the chat to a team member (or unassigns it with null). When it goes
 * to someone new, the customer is told who now looks after them and the number
 * to reach them on. `notice` says what happened to that message; the
 * assignment itself is saved either way.
 */
type Context = { params: Promise<{ id: string }> };

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: NextRequest, context: Context) {
  try {
    const { id } = await context.params;
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user)
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const body = (await request.json().catch(() => ({}))) as {
      agent_id?: unknown;
    };
    const agentId =
      body.agent_id === null
        ? null
        : typeof body.agent_id === 'string'
          ? body.agent_id
          : undefined;
    if (agentId === undefined || (agentId !== null && !UUID_RE.test(agentId))) {
      return NextResponse.json(
        { error: 'agent_id must be a user id or null' },
        { status: 400 }
      );
    }

    // Row level security: only someone who can see the chat may change it.
    const { data: visible } = await supabase
      .from('conversations')
      .select('id, user_id, tenant_id, assigned_agent_id')
      .eq('id', id)
      .maybeSingle();
    if (!visible)
      return NextResponse.json(
        { error: 'Conversation not found' },
        { status: 404 }
      );
    if (!(await canActOnConversation(supabase, user.id, visible))) {
      return NextResponse.json({ error: 'Not allowed' }, { status: 403 });
    }

    const db = supabaseAdmin();
    if (
      agentId &&
      (!visible.tenant_id ||
        !(await isTenantAgent(db, visible.tenant_id, agentId)))
    ) {
      return NextResponse.json(
        { error: 'That person is not on this team' },
        { status: 400 }
      );
    }

    const { error } = await db
      .from('conversations')
      .update({ assigned_agent_id: agentId })
      .eq('id', id);
    if (error) {
      console.error('[conversations/assign] update failed:', error.message);
      return NextResponse.json(
        { error: 'Could not update the assignment' },
        { status: 500 }
      );
    }

    const changed = agentId !== null && agentId !== visible.assigned_agent_id;
    const [notice, agentNotice]: [AssignmentNotice | null, AgentNotice | null] =
      changed
        ? await Promise.all([
            notifyCustomerOfAssignment(db, id, agentId),
            notifyAgentOfAssignment(db, id, agentId),
          ])
        : [null, null];
    return NextResponse.json({
      assigned: true,
      agent_id: agentId,
      notice,
      agent_notice: agentNotice,
    });
  } catch (error) {
    console.error('[conversations/assign] unexpected error:', error);
    return NextResponse.json(
      { error: 'Could not update the assignment' },
      { status: 500 }
    );
  }
}
