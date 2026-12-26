import { NextRequest, NextResponse } from "next/server";

import { localAgentOrigin } from "@/lib/local-agent";

export async function GET() {
  const agentApiUrl = localAgentOrigin();
  if (!agentApiUrl) return NextResponse.json({ error: "此接口仅供本地工作台使用" }, { status: 403 });
  const response = await fetch(`${agentApiUrl}/api/backlink-blacklist`, {
    cache: "no-store",
  });

  const payload = await response.json();
  return NextResponse.json(payload, { status: response.status });
}

export async function POST(request: NextRequest) {
  const agentApiUrl = localAgentOrigin();
  if (!agentApiUrl) return NextResponse.json({ error: "此接口仅供本地工作台使用" }, { status: 403 });
  const body = await request.json();
  const response = await fetch(`${agentApiUrl}/api/backlink-blacklist`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  const payload = await response.json();
  return NextResponse.json(payload, { status: response.status });
}

export async function DELETE(request: NextRequest) {
  const agentApiUrl = localAgentOrigin();
  if (!agentApiUrl) return NextResponse.json({ error: "此接口仅供本地工作台使用" }, { status: 403 });
  const body = await request.json();
  const response = await fetch(`${agentApiUrl}/api/backlink-blacklist`, {
    method: "DELETE",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  const payload = await response.json();
  return NextResponse.json(payload, { status: response.status });
}
