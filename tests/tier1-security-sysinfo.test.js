import test from "node:test";
import assert from "node:assert/strict";
import esmock from "esmock";

async function loadSysinfo() {
    const execCalls = [];
    let lineHandler = null;
    const mod = await esmock("../src/mcp/servers/extended/sysinfo-mcp.js", {
        readline: {
            createInterface: () => ({ on: (event, cb) => { if (event === "line") lineHandler = cb; } })
        },
        child_process: {
            execFile: (cmd, args, opts, cb) => {
                execCalls.push({ cmd, args, opts });
                cb(null, { stdout: "", stderr: "" });
            }
        }
    });

    async function callTool(name, args) {
        const originalWrite = process.stdout.write;
        let output = "";
        process.stdout.write = chunk => { output += chunk; return true; };
        try {
            await lineHandler(JSON.stringify({
                jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args }
            }));
        } finally {
            process.stdout.write = originalWrite;
        }
        return JSON.parse(output);
    }
    return { mod, execCalls, callTool };
}

test("sysinfo: sort field is allowlisted, no shell interpolation", async () => {
    const { mod, execCalls, callTool } = await loadSysinfo();
    for (const sort of ["%cpu; rm -rf /", "%cpu && id", "$(whoami)", "-%cpu"]) {
        const built = mod.buildProcessesCommand({ sort });
        assert.ok(built.error, `must reject sort=${sort}`);
        const res = await callTool("system.processes", { sort });
        assert.match(JSON.stringify(res.result), /invalid sort field/);
    }
    assert.equal(execCalls.length, 0, "invalid input never reaches execFile");

    const built = mod.buildProcessesCommand({ sort: "%mem", limit: 5000, search: "node" });
    assert.equal(built.cmd, "ps");
    assert.deepEqual(built.args, ["-eo", "pid,user,%cpu,%mem,etime,state,comm,args", "--sort=-%mem"]);
    assert.equal(built.limit, 200, "limit is clamped");
    assert.equal(built.search, "node");

    await callTool("system.processes", { sort: "%cpu" });
    assert.deepEqual(execCalls[0].args, ["-eo", "pid,user,%cpu,%mem,etime,state,comm,args", "--sort=-%cpu"]);
});

test("sysinfo: service unit/action are validated before sudo", async () => {
    const { mod, execCalls, callTool } = await loadSysinfo();
    for (const unit of ["ssh.service; reboot", "foo bar", "--root", "a\nb", "$(id)"]) {
        assert.ok(mod.buildServicesCommand({ action: "restart", unit }).error, `must reject unit=${unit}`);
        const res = await callTool("system.services", { action: "restart", unit });
        assert.match(JSON.stringify(res.result), /invalid unit/);
    }
    assert.ok(mod.buildServicesCommand({ action: "reboot", unit: "ssh.service" }).error, "action allowlisted");

    const built = mod.buildServicesCommand({ action: "restart", unit: "ssh.service" });
    assert.deepEqual(built, { cmd: "sudo", args: ["systemctl", "restart", "ssh.service"] });
    await callTool("system.services", { action: "restart", unit: "ssh.service" });
    assert.deepEqual(execCalls[0], {
        cmd: "sudo",
        args: ["systemctl", "restart", "ssh.service"],
        opts: { maxBuffer: 20 * 1024 * 1024 }
    });

    const listing = mod.buildServicesCommand({});
    assert.deepEqual(listing.args, ["list-units", "--type=service", "--all", "--no-pager", "--plain", "--no-legend"]);
});

test("sysinfo: journal filters are validated and passed as separate args", async () => {
    const { mod, execCalls, callTool } = await loadSysinfo();
    assert.ok(mod.buildLogsCommand({ unit: "x; rm -rf /" }).error);
    assert.ok(mod.buildLogsCommand({ priority: "info; reboot" }).error);
    assert.ok(mod.buildLogsCommand({ since: '2024-01-01"; id' }).error);
    assert.ok(mod.buildLogsCommand({ since: "a\nb" }).error);

    const res = await callTool("system.logs", { unit: "ssh.service; id", priority: "info" });
    assert.match(JSON.stringify(res.result), /invalid unit/);
    assert.equal(execCalls.length, 0);

    const built = mod.buildLogsCommand({ unit: "ssh.service", priority: "err", since: "-2h", lines: 99999 });
    assert.deepEqual(built, {
        cmd: "journalctl",
        args: ["--output=json", "-u=ssh.service", "-p=err", "--since=-2h", "-n", "1000"]
    });
    await callTool("system.logs", { unit: "ssh.service", priority: "err", since: "-2h", lines: 5 });
    assert.ok(execCalls[0].args.every(arg => typeof arg === "string" && !arg.includes(";")));
});
