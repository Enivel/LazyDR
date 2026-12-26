import { connection } from "next/server";
import { BacklinkConsole } from "@/components/backlink-console";
import { localWorkbench } from "../../runtime/mode.mjs";

export default async function Home() {
  await connection();
  return <BacklinkConsole localAdmin={Reflect.get(globalThis, localWorkbench) === true} />;
}
