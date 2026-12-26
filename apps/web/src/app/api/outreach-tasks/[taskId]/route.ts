import { NextRequest, NextResponse } from "next/server";

import { localAgentOrigin } from "@/lib/local-agent";

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ taskId: string }> },
) {
  const agentApiUrl = localAgentOrigin();
  if (!agentApiUrl) return NextResponse.json({ error: "此接口仅供本地工作台使用" }, { status: 403 });
  const { taskId } = await params;
  const response = await fetch(`${agentApiUrl}/api/outreach-tasks/${encodeURIComponent(taskId)}`, {
    cache: "no-store",
  });

  const payload = await response.json();
  return NextResponse.json(payload, { status: response.status });
}
