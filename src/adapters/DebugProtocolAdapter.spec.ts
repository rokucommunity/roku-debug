/* eslint-disable prefer-arrow-callback */

import { expect } from 'chai';
import { DebugProtocolClient } from '../debugProtocol/client/DebugProtocolClient';
import { ProtocolCapabilities } from '../debugProtocol/client/ProtocolCapabilities';
import { DebugProtocolAdapter, KeyType } from './DebugProtocolAdapter';
import { createSandbox } from 'sinon';
import { VariableType, VariablesResponse } from '../debugProtocol/events/responses/VariablesResponse';
import { DebugProtocolServer } from '../debugProtocol/server/DebugProtocolServer';
import { defer, util } from '../util';
import { standardizePath as s } from 'brighterscript';
import { DebugProtocolServerTestPlugin } from '../debugProtocol/DebugProtocolServerTestPlugin.spec';
import { AllThreadsStoppedUpdate } from '../debugProtocol/events/updates/AllThreadsStoppedUpdate';
import { ErrorCode, StopReason } from '../debugProtocol/Constants';
import { ThreadsResponse } from '../debugProtocol/events/responses/ThreadsResponse';
import { StackTraceV3Response } from '../debugProtocol/events/responses/StackTraceV3Response';
import { AddBreakpointsResponse } from '../debugProtocol/events/responses/AddBreakpointsResponse';
import { BreakpointManager } from '../managers/BreakpointManager';
import { SourceMapManager } from '../managers/SourceMapManager';
import { LocationManager } from '../managers/LocationManager';
import { Project, ProjectManager } from '../managers/ProjectManager';
import { AddBreakpointsRequest } from '../debugProtocol/events/requests/AddBreakpointsRequest';
import { AddConditionalBreakpointsRequest } from '../debugProtocol/events/requests/AddConditionalBreakpointsRequest';
import { AddConditionalBreakpointsResponse } from '../debugProtocol/events/responses/AddConditionalBreakpointsResponse';
import { RemoveBreakpointsResponse } from '../debugProtocol/events/responses/RemoveBreakpointsResponse';
import { BreakpointVerifiedUpdate } from '../debugProtocol/events/updates/BreakpointVerifiedUpdate';
import { RemoveBreakpointsRequest } from '../debugProtocol/events/requests/RemoveBreakpointsRequest';
import type { AfterSendRequestEvent } from '../debugProtocol/client/DebugProtocolClientPlugin';
import { GenericV3Response } from '../debugProtocol/events/responses/GenericV3Response';
import { RendezvousTracker } from '../RendezvousTracker';
import { EventEmitter } from 'events';
import { FakeRceConsoleServer } from '../FakeRceConsoleServer.spec';
const sinon = createSandbox();

/**
 * Minimal fake standing in for roku-deploy's RokuDeploySocket. A real RokuDeploySocket is itself an
 * EventEmitter ('connect'|'ready'|'data'|'close'|'error', ...), so extending Node's EventEmitter
 * directly gives correct on/removeListener/emit semantics.
 */
class FakeRokuDeploySocket extends EventEmitter {
    public writtenChunks: Array<string | Buffer> = [];

    public destroyed = false;

    /**
     * Mirrors RokuDeploySocket#connect(): emits 'connect' then 'ready', then invokes the connect
     * listener, exactly like net.Socket does.
     */
    public connect(connectListener?: () => void): this {
        this.emit('connect');
        this.emit('ready');
        connectListener?.();
        return this;
    }

    public write(data: string | Buffer): boolean {
        this.writtenChunks.push(data);
        return true;
    }

    public destroy(): this {
        this.destroyed = true;
        return this;
    }

    public end(): this {
        return this;
    }

    public setTimeout(timeout: number, callback?: () => void): this {
        return this;
    }
}

let cwd = s`${process.cwd()}`;
let tmpDir = s`${cwd}/.tmp`;
let rootDir = s`${tmpDir}/rootDir`;
const outDir = s`${tmpDir}/out`;
/**
 * A path to main.brs
 */
const srcPath = `${rootDir}/source/main.brs`;

describe('DebugProtocolAdapter', function() {
    //allow these tests to run for longer since there's more IO overhead due to the socket logic
    this.timeout(3000);
    let adapter: DebugProtocolAdapter;
    let server: DebugProtocolServer;
    let client: DebugProtocolClient;
    let plugin: DebugProtocolServerTestPlugin;
    let breakpointManager: BreakpointManager;
    let projectManager: ProjectManager;
    let launchConfig = {
        host: '192.168.1.5',
        remotePort: 8060
    };
    let deviceInfo = {
        softwareVersion: '11.5.0'
    };
    let rendezvousTracker = new RendezvousTracker(deviceInfo, launchConfig as any);

    beforeEach(async () => {
        sinon.stub(console, 'log').callsFake((...args) => { });
        //`device` addresses the adapter's client sockets; `host` remains only as the DebugProtocolServer bind address
        const options = {
            controlPort: undefined as number,
            host: '127.0.0.1',
            device: { host: '127.0.0.1' }
        };
        const sourcemapManager = new SourceMapManager();
        const locationManager = new LocationManager(sourcemapManager);
        const rendezvousTracker = new RendezvousTracker({}, {} as any);
        breakpointManager = new BreakpointManager(sourcemapManager, locationManager);
        projectManager = new ProjectManager({
            breakpointManager: breakpointManager,
            locationManager: locationManager
        });
        projectManager.mainProject = new Project({
            rootDir: rootDir,
            files: [],
            outDir: outDir,
            enhanceREPLCompletions: false
        });
        adapter = new DebugProtocolAdapter(options, projectManager, breakpointManager, rendezvousTracker, deviceInfo);

        if (!options.controlPort) {
            options.controlPort = await util.getPort();
        }
        server = new DebugProtocolServer(options);
        plugin = server.plugins.add(new DebugProtocolServerTestPlugin());
        await server.start();
    });

    afterEach(async () => {
        sinon.restore();
        await client?.destroy(true);
        //shut down and destroy the server after each test
        await server?.stop();
        await util.sleep(10);
    });

    /**
     * Handles the initial connection and the "stop at first byte code" flow
     */
    async function initialize() {
        sinon.stub(adapter, 'processTelnetOutput').callsFake(async () => { });

        await adapter.connect();
        await adapter['createDebugProtocolClient']();

        client = adapter['client'];
        client['options'].shutdownTimeout = 100;
        client['options'].exitChannelTimeout = 100;
        //disable logging for tests because they clutter the test output
        client['logger'].logLevel = 'off';
        await Promise.all([
            adapter.once('suspend'),
            plugin.server.sendUpdate(
                AllThreadsStoppedUpdate.fromJson({
                    stopReason: StopReason.Break,
                    stopReasonDetail: 'initial stop',
                    threadIndex: 0
                })
            )
        ]);

        //the stackTrace request first sends a threads request
        plugin.pushResponse(
            ThreadsResponse.fromJson({
                requestId: undefined,
                threads: [{
                    filePath: 'pkg:/source/main.brs',
                    lineNumber: 12,
                    functionName: 'main',
                    isPrimary: true,
                    isDetached: false,
                    codeSnippet: '',
                    stopReason: StopReason.Break,
                    stopReasonDetail: 'because'
                }]
            })
        );
        //then it sends the stacktrace request
        plugin.pushResponse(
            StackTraceV3Response.fromJson({
                requestId: undefined,
                entries: [{
                    filePath: 'pkg:/source/main.brs',
                    functionName: 'main',
                    lineNumber: 12
                }]
            })
        );
        //load stack frames
        await adapter.getStackTrace(0);
    }

    describe('createDebugProtocolClient', () => {
        it('bails out gracefully when the client closes while connect is in flight', async () => {
            sinon.stub(adapter, 'processTelnetOutput').callsFake(async () => { });
            await adapter.connect();
            //filters that were queued before the client existed
            adapter['pendingExceptionBreakpointFilters'] = [{ filter: 'caught' }] as any;

            sinon.stub(DebugProtocolClient.prototype, 'destroy').resolves();
            sinon.stub(DebugProtocolClient.prototype, 'connect').callsFake(async function connect(this: DebugProtocolClient) {
                //the device kills the session it just accepted: the client's emit defers a tick, so
                //stay "connecting" long enough for the adapter's 'close' handler to run (clearing
                //adapter.client) while this connect is still settling
                (this as any).emit('close');
                await util.sleep(10);
                return true;
            });

            //must not throw (this used to crash reading setExceptionBreakpoints off the cleared client)
            await adapter['createDebugProtocolClient']();

            expect(adapter['client']).to.be.undefined;
            expect(adapter['connected']).to.be.false;
            //the queued filters survive for the next connection
            expect(adapter['pendingExceptionBreakpointFilters']).to.eql([{ filter: 'caught' }]);
        });
    });

    describe('execution requests after the client is gone', () => {
        //the client is cleared on 'close'/'app-exit', but the IDE may still send these requests.
        //See https://github.com/rokucommunity/roku-debug/issues/433
        it('do not throw when the client is undefined', async () => {
            adapter['client'] = undefined;
            await adapter.continue();
            await adapter.pause();
            await adapter.stepOver(0);
            await adapter.stepInto(0);
            await adapter.stepOut(0);
        });
    });

    describe('getStackTrace', () => {
        it('recovers when there are no stack frames', async () => {
            await initialize();
            //should not throw exception
            expect(
                await adapter.getStackTrace(-1)
            ).to.eql([]);
        });

        it('returns empty array when device responds with THREAD_DETACHED', async () => {
            await initialize();
            // clear the cache so a new request is sent for thread 0
            delete adapter['cache']['stack trace for thread 0'];
            plugin.pushResponse(
                GenericV3Response.fromJson({
                    requestId: undefined,
                    errorCode: ErrorCode.THREAD_DETACHED
                })
            );
            expect(
                await adapter.getStackTrace(0)
            ).to.eql([]);
        });

        it('returns empty array for any non-OK error code', async () => {
            await initialize();
            delete adapter['cache']['stack trace for thread 0'];
            plugin.pushResponse(
                GenericV3Response.fromJson({
                    requestId: undefined,
                    errorCode: ErrorCode.OTHER_ERR
                })
            );
            expect(
                await adapter.getStackTrace(0)
            ).to.eql([]);
        });
    });

    describe('syncBreakpoints', () => {
        it('retries at next sync() to delete breakpoints if first request failed', async () => {
            await initialize();
            //disable auto breakpoint verification
            client.capabilities = new ProtocolCapabilities('3.2.0');

            //add a single breakpoint first and do a diff to lock in the diff
            const bp2 = breakpointManager.setBreakpoint(srcPath, { line: 2 });

            await breakpointManager.getDiff(projectManager.getAllProjects());

            //add breakpoints
            const [bp1, bp3] = breakpointManager.replaceBreakpoints(srcPath, [
                { line: 1 },
                { line: 3 }
            ]);

            //sync the breakpoints so they get added
            plugin.pushResponse(AddBreakpointsResponse.fromJson({
                breakpoints: [{
                    id: 8,
                    errorCode: ErrorCode.OK,
                    ignoreCount: 0
                }, {
                    id: 9,
                    errorCode: ErrorCode.OK,
                    ignoreCount: 0
                }],
                requestId: 1
            }));

            //sync the breakpoints. this request will fail, so try deleting the breakpoints again later
            await adapter.syncBreakpoints();

            //now try to delete the breakpoints
            breakpointManager.deleteBreakpoints([bp1, bp3]);

            //complete request failure because debugger not stopped
            plugin.pushResponse(GenericV3Response.fromJson({
                errorCode: ErrorCode.NOT_STOPPED,
                requestId: 1
            }));

            //sync the breakpoints again. ask to delete the breakpoints, but it fails.
            await adapter.syncBreakpoints();

            expect(
                [...breakpointManager.failedDeletions.values()].map(x => x.deviceId)
            ).to.eql([8, 9]);

            plugin.pushResponse(RemoveBreakpointsResponse.fromJson({
                breakpoints: [{
                    id: 8,
                    errorCode: ErrorCode.OK,
                    ignoreCount: 0
                }, {
                    id: 9,
                    errorCode: ErrorCode.OK,
                    ignoreCount: 0
                }],
                requestId: 1
            }));

            await adapter.syncBreakpoints();
            expect(plugin.getLatestRequest<RemoveBreakpointsRequest>().data.breakpointIds).to.eql([8, 9]);
        });

        it('removes any newly-added breakpoints that have errors', async () => {
            await initialize();

            const [bp1, bp2] = breakpointManager.replaceBreakpoints(srcPath, [
                { line: 1 },
                { line: 2 }
            ]);

            plugin.pushResponse(AddBreakpointsResponse.fromJson({
                breakpoints: [{
                    id: 3,
                    errorCode: ErrorCode.OK,
                    ignoreCount: 0
                }, {
                    id: 4,
                    errorCode: ErrorCode.INVALID_ARGS,
                    ignoreCount: 0
                }],
                requestId: 1
            }));

            //sync breakpoints
            await adapter.syncBreakpoints();

            //the bad breakpoint (id=2) should now be removed
            expect(breakpointManager.getBreakpoints([bp1, bp2])).to.eql([bp1]);
        });

        it('only allows one to run at a time', async () => {
            let concurrentCount = 0;
            let maxConcurrentCount = 0;

            sinon.stub(adapter, '_syncBreakpoints').callsFake(async () => {
                console.log('_syncBreakpoints');
                concurrentCount++;
                maxConcurrentCount = Math.max(0, concurrentCount);
                //several nextticks here to give other promises a chance to run
                await util.sleep(0);
                maxConcurrentCount = Math.max(0, concurrentCount);
                await util.sleep(0);
                maxConcurrentCount = Math.max(0, concurrentCount);
                await util.sleep(0);
                maxConcurrentCount = Math.max(0, concurrentCount);
                await util.sleep(0);
                maxConcurrentCount = Math.max(0, concurrentCount);
                concurrentCount--;
            });

            await Promise.all([
                adapter.syncBreakpoints(),
                adapter.syncBreakpoints(),
                adapter.syncBreakpoints(),
                adapter.syncBreakpoints(),
                adapter.syncBreakpoints(),
                adapter.syncBreakpoints(),
                adapter.syncBreakpoints(),
                adapter.syncBreakpoints(),
                adapter.syncBreakpoints(),
                adapter.syncBreakpoints(),
                adapter.syncBreakpoints()
            ]);
            expect(maxConcurrentCount).to.eql(1);
        });

        it('removes "added" breakpoints that show up after a breakpoint was already removed', async () => {
            const bpId = 123;
            const bpLine = 12;
            await initialize();

            //force the client to expect the device to verify breakpoints (instead of auto-verifying them as soon as seen)
            client.capabilities = new ProtocolCapabilities('3.2.0');

            breakpointManager.setBreakpoint(srcPath, {
                line: bpLine
            });

            let bpResponseDeferred = defer();

            //once the breakpoint arrives at the server
            let bpAtServerPromise = new Promise<void>((resolve) => {
                let handled = false;
                const tempPlugin = server.plugins.add({
                    provideResponse: (event) => {
                        if (!handled && event.request instanceof AddBreakpointsRequest) {
                            handled = true;
                            //resolve the outer promise
                            resolve();
                            //return a deferred promise for us to flush later
                            return bpResponseDeferred.promise;
                        }
                    }
                });
            });

            plugin.pushResponse(
                AddBreakpointsResponse.fromJson({
                    requestId: 1,
                    breakpoints: [{
                        id: bpId,
                        errorCode: ErrorCode.OK,
                        ignoreCount: 0
                    }]
                })
            );
            //sync the breakpoints to mark this one as "sent to device"
            void adapter.syncBreakpoints();
            //wait for the request to arrive at the server (it will be stuck pending until we resolve the bpResponseDeferred)
            await bpAtServerPromise;

            //delete the breakpoint (before we ever got the deviceId from the server)
            breakpointManager.replaceBreakpoints(srcPath, []);

            //run another breakpoint diff to simulate the breakpoint being deleted before the device responded with the device IDs
            await breakpointManager.getDiff(projectManager.getAllProjects());

            //sync the breakpoints again, forcing the bp to be fully deleted
            let syncPromise = adapter.syncBreakpoints();
            //since the breakpoints were deleted before getting deviceIDs, there should be no request sent
            bpResponseDeferred.resolve();
            //wait for the second sync to finish
            await syncPromise;

            //response for the "remove breakpoints" request triggered later
            plugin.pushResponse(
                RemoveBreakpointsResponse.fromJson({
                    requestId: 1,
                    breakpoints: [{
                        id: bpId,
                        errorCode: ErrorCode.OK,
                        ignoreCount: 0
                    }]
                })
            );

            //listen for the next sent RemoveBreakpointsRequest
            const sentRequestPromise = client.plugins.onceIf<AfterSendRequestEvent<RemoveBreakpointsRequest>>('afterSendRequest', (event) => {
                return event.request instanceof RemoveBreakpointsRequest;
            }, 0);

            //now push the "bp verified" event
            //the client should recognize that these breakpoints aren't avaiable client-side, and ask the server to delete them
            await server.sendUpdate(
                BreakpointVerifiedUpdate.fromJson({
                    breakpoints: [{
                        id: bpId
                    }]
                })
            );

            //wait for the request to be sent
            expect(
                (await sentRequestPromise).request?.data.breakpointIds
            ).to.eql([bpId]);
        });

        it('excludes non-numeric breakpoint IDs', async () => {
            await initialize();

            const breakpoint = adapter['breakpointManager'].setBreakpoint(`${rootDir}/source/main.brs`, {
                line: 12
            });
            plugin.pushResponse(
                AddBreakpointsResponse.fromJson({
                    breakpoints: [{ id: 10 } as any],
                    requestId: 1
                })
            );
            //sync the breakpoints to mark this one as "sent to device"
            await adapter.syncBreakpoints();

            // //replace the breakpoints before they were verified
            // adapter['breakpointManager'].replaceBreakpoints(`${rootDir}/source/main.brs`, []);
            // breakpoint.deviceId = undefined;

            // //sync the breakpoints again. Since the breakpoint doesn't have an ID, we shouldn't send any request
            // await adapter.syncBreakpoints();

            // expect(plugin.latestRequest?.constructor.name).not.to.eql(RemoveBreakpointsResponse.name);
        });

        it('skips sending AddBreakpoints and AddConditionalBreakpoints command when there are no breakpoints', async () => {
            await initialize();

            await adapter.syncBreakpoints();
            const reqs = [
                plugin.getRequest(-2)?.constructor.name,
                plugin.getRequest(-1)?.constructor.name
            ];
            expect(reqs).not.to.include(AddBreakpointsRequest.name);
            expect(reqs).not.to.include(AddConditionalBreakpointsRequest.name);
        });

        it('skips sending AddConditionalBreakpoints command when there were only standard breakpoints', async () => {
            await initialize();

            adapter['breakpointManager'].setBreakpoint(`${rootDir}/source/main.brs`, {
                line: 12
            });

            //let the "add" request go through
            plugin.pushResponse(
                AddConditionalBreakpointsResponse.fromJson({
                    breakpoints: [],
                    requestId: 1
                })
            );
            await adapter.syncBreakpoints();
            const reqs = [
                plugin.getRequest(-2)?.constructor.name,
                plugin.getRequest(-1)?.constructor.name
            ];
            expect(reqs).to.include(AddBreakpointsRequest.name);
            expect(reqs).not.to.include(AddConditionalBreakpointsRequest.name);
        });

        it('skips sending AddBreakpoints command when there only conditional breakpoints', async () => {
            await initialize();

            adapter['breakpointManager'].setBreakpoint(`${rootDir}/source/main.brs`, {
                line: 12,
                condition: 'true'
            });

            //let the "add" request go through
            plugin.pushResponse(
                AddBreakpointsResponse.fromJson({
                    breakpoints: [],
                    requestId: 1
                })
            );
            await adapter.syncBreakpoints();
            const reqs = [
                plugin.getRequest(-2)?.constructor.name,
                plugin.getRequest(-1)?.constructor.name
            ];
            expect(reqs).not.to.include(AddBreakpointsRequest.name);
            expect(reqs).to.include(AddConditionalBreakpointsRequest.name);
        });

        it('does not crash when client is undefined', async () => {
            // Do NOT call initialize() — this leaves adapter['client'] as undefined,
            // simulating a breakpoint being set before the debug protocol client connects.
            // isAtDebuggerPrompt is a getter that returns false when client is undefined,
            // so no stubbing needed.

            // Should not throw
            await adapter._syncBreakpoints();
        });

        //Regression tests for DAP crash: unhandledRejection - Cannot read properties of undefined (reading 'addBreakpoints').
        //After the protocol client closes mid-session, this.client becomes undefined but this.connected
        //is never reset — and even when both flags agree, an await inside _syncBreakpoints can yield
        //while the close handler nulls the client. Either path crashes at `this.client.addBreakpoints(...)`.
        //See https://github.com/rokucommunity/vscode-brightscript-language/issues/811 for the full report.
        it('does not crash when client closes after connect leaves connected flag stale', async () => {
            await initialize();
            //force the fallback capabilities to a protocol version that supports breakpoint
            //registration while running (production crash was on protocol 3.5.0). Without this,
            //the second guard short-circuits on protocols <3.2.0 and never reaches this.client.addBreakpoints.
            adapter['fallbackCapabilities'] = new ProtocolCapabilities('3.5.0');
            //add a breakpoint so the diff has an 'added' entry — forces the function past the early returns into this.client.addBreakpoints
            breakpointManager.replaceBreakpoints(srcPath, [{ line: 1 }]);
            //simulate the device disconnecting mid-session: the close handler sets this.client = undefined
            //but the existing code never resets this.connected, so the entry guard at the top of _syncBreakpoints
            //still passes
            adapter['client'] = undefined;
            //precondition: stale connected flag is the root cause of the production crash
            expect(adapter.connected).to.be.true;

            //should not throw — currently crashes at `this.client.addBreakpoints(...)`
            await adapter.syncBreakpoints();
        });

        it('does not crash when client becomes undefined mid-sync (TOCTOU between guard and addBreakpoints)', async () => {
            await initialize();
            breakpointManager.replaceBreakpoints(srcPath, [{ line: 1 }]);
            //simulate close handler running during the getDiff await — the entry guard already passed, then the client gets nulled
            sinon.stub(breakpointManager, 'getDiff').callsFake(() => {
                adapter['client'] = undefined;
                return Promise.resolve({
                    added: [{
                        pkgPath: 'pkg:/source/main.brs',
                        line: 1,
                        srcHash: 'a',
                        destHash: 'a'
                    } as any],
                    removed: [],
                    unchanged: []
                });
            });

            //should not throw — currently crashes at `this.client.addBreakpoints(...)`
            await adapter.syncBreakpoints();
        });

        it('pushes pending breakpoints to a fresh client after the previous one closed (relaunch/reload recovery)', async () => {
            await initialize();
            adapter['fallbackCapabilities'] = new ProtocolCapabilities('3.5.0');

            //user sets a breakpoint while the first client is alive
            breakpointManager.replaceBreakpoints(srcPath, [{ line: 1 }]);
            plugin.pushResponse(AddBreakpointsResponse.fromJson({
                breakpoints: [{ id: 1, errorCode: ErrorCode.OK, ignoreCount: 0 }],
                requestId: 1
            }));
            await adapter.syncBreakpoints();

            //device disconnects: trigger the real close handler so adapter state matches production
            //(matches the bad window from https://github.com/rokucommunity/vscode-brightscript-language/issues/811 — between close and app-exit firing).
            adapter['client']['emitter'].emit('close');

            //post-fix invariant: the close handler resets connected so subsequent syncs early-return
            expect(adapter.connected).to.be.false;

            //user adds another breakpoint while the client is offline
            breakpointManager.replaceBreakpoints(srcPath, [{ line: 1 }, { line: 2 }]);

            //the no-client sync must not crash; with connected=false it early-returns before getDiff
            //so the breakpoint baseline is preserved for the next reconnect
            await adapter.syncBreakpoints();

            //app-exit fires ~200ms after close in production and resets the breakpoint baseline so the
            //next client sees every breakpoint as a fresh add (BrightScriptDebugSession.resetSessionState)
            breakpointManager.clearBreakpointLastState();

            //a fresh protocol client comes online (the test server is not designed for reconnects, so
            //stand up a stub client that captures what sync would send to the new device)
            const sentBreakpoints: { lineNumber: number }[] = [];
            adapter['client'] = {
                capabilities: new ProtocolCapabilities('3.5.0'),
                isStopped: true,
                addBreakpoints: (bps: { lineNumber: number }[]) => {
                    sentBreakpoints.push(...bps);
                    return Promise.resolve({
                        data: {
                            errorCode: ErrorCode.OK,
                            breakpoints: bps.map((_, i) => ({ id: 100 + i, errorCode: ErrorCode.OK }))
                        }
                    });
                }
            } as any;
            adapter['connected'] = true;

            await adapter.syncBreakpoints();

            expect(sentBreakpoints.map(x => x.lineNumber).sort()).to.eql([1, 2]);
        });
    });

    describe('getVariable', () => {
        it('works for local vars', async () => {
            await initialize();

            plugin.pushResponse(
                VariablesResponse.fromJson({
                    requestId: undefined,
                    variables: [
                        {
                            isConst: false,
                            isContainer: true,
                            refCount: 1,
                            type: VariableType.AssociativeArray,
                            value: undefined,
                            childCount: 4,
                            keyType: VariableType.String,
                            name: 'm'
                        },
                        {
                            isConst: false,
                            isContainer: false,
                            refCount: 1,
                            type: VariableType.String,
                            value: '1.0.0',
                            name: 'apiVersion'
                        }
                    ]
                })
            );
            const vars = await adapter.getLocalVariables(1);
            expect(
                vars?.children.map(x => x.evaluateName)
            ).to.eql([
                'm',
                'apiVersion'
            ]);
        });

        it('works for object properties', async () => {
            await initialize();

            //load the stack trace which is required for variable requests to work
            const frames = await adapter.getStackTrace(0);
            const frameId = frames[0].frameId;

            plugin.pushResponse(
                VariablesResponse.fromJson({
                    requestId: undefined,
                    variables: [
                        {
                            isConst: false,
                            isContainer: true,
                            refCount: 1,
                            type: VariableType.AssociativeArray,
                            value: undefined,
                            keyType: VariableType.String,
                            children: [{
                                isConst: false,
                                isContainer: false,
                                refCount: 1,
                                type: VariableType.String,
                                name: 'name',
                                value: 'bob'
                            }, {
                                isConst: false,
                                isContainer: false,
                                refCount: 1,
                                type: VariableType.Integer,
                                name: 'age',
                                value: 12
                            }]
                        }
                    ]
                })
            );
            const container = await adapter.getVariable('person', frameId);
            expect(
                container?.children.map(x => x.evaluateName)
            ).to.eql([
                'person["name"]',
                'person["age"]',
                //For arrays or objects with children we add a $count property for the number of items or children
                '2'
            ]);
            //the top level object should be an AA
            expect(container.type).to.eql(VariableType.AssociativeArray);
            expect(container.keyType).to.eql(KeyType.string);
            expect(container.namedVariables).to.eql(3);
            expect(container.indexedVariables).to.eql(0);

            //the children should NOT look like objects
            expect(container.children[0].keyType).not.to.exist;
            expect(container.children[0].namedVariables).to.eql(0);
            expect(container.children[0].indexedVariables).to.eql(0);
            expect(container.children[0].children).to.eql([]);

            expect(container.children[1].keyType).not.to.exist;
            expect(container.children[1].namedVariables).to.eql(0);
            expect(container.children[1].indexedVariables).to.eql(0);
            expect(container.children[1].children).to.eql([]);
        });
    });

    it('creates evaluate container with keyType string', () => {
        let container = adapter['createEvaluateContainer'](
            {
                isConst: false,
                isContainer: true,
                refCount: 1,
                type: VariableType.AssociativeArray,
                value: undefined,
                childCount: 1,
                keyType: VariableType.String,
                name: 'm',
                children: [{
                    isConst: false,
                    isContainer: true,
                    refCount: 1,
                    type: VariableType.AssociativeArray,
                    value: undefined,
                    childCount: 0,
                    keyType: VariableType.String,
                    name: 'child'
                }]
            },
            'm',
            undefined
        );
        expect(container.children[0].evaluateName).to.eql('m["child"]');
    });

    it('creates evaluate container with keyType integer', () => {
        let container = adapter['createEvaluateContainer'](
            {
                isConst: false,
                isContainer: true,
                refCount: 1,
                type: VariableType.AssociativeArray,
                value: undefined,
                childCount: 1,
                keyType: VariableType.Integer,
                name: 'm',
                children: [{
                    isConst: false,
                    isContainer: true,
                    refCount: 1,
                    type: VariableType.AssociativeArray,
                    value: undefined,
                    childCount: 0,
                    keyType: VariableType.Integer,
                    name: 'child'
                }]
            },
            'm',
            undefined
        );
        expect(container.children[0].evaluateName).to.eql('m[0]');
    });

    describe('processTelnetOutput', () => {
        it('does not crash and triggers shutdown when the socket errors after the connection is established', async () => {
            // Stub the settle method so processTelnetOutput completes without a real connection
            sinon.stub(adapter as any, 'settleCompileClient').resolves('');
            // Inject a fake telnet socket instead of opening a real one
            const fakeRokuDeploySocket = new FakeRokuDeploySocket();
            sinon.stub(adapter as any, 'createRokuDeploySocket').returns(fakeRokuDeploySocket);

            await adapter.processTelnetOutput();

            // The deferred is now resolved. Emitting an error on the still-live socket
            // (simulating ECONNRESET on device disconnect) must not throw.
            expect(() => {
                adapter['compileClient'].emit('error', new Error('read ECONNRESET'));
            }).not.to.throw();

            // Node.js always fires 'close' after 'error' on a socket. Verify that the
            // close handler resolves compileClientClosed, which is the signal used by
            // destroyCompileClient() to know teardown is complete.
            expect(adapter['compileClientClosed'].isResolved).to.be.false;
            adapter['compileClient'].emit('close');
            expect(adapter['compileClientClosed'].isResolved).to.be.true;
        });

        describe('when the console refuses the connection', () => {
            let consoleServer: FakeRceConsoleServer;

            async function useConsoleServer(...rejections: number[]) {
                consoleServer = new FakeRceConsoleServer(rejections);
                adapter['options'].device = await consoleServer.start();
                adapter['consoleRetryDelay'] = 10;
            }

            afterEach(async () => {
                await adapter.destroy();
                await consoleServer.stop();
            });

            //https://github.com/rokucommunity/vscode-brightscript-language/issues/913
            it('rejects connect() instead of crashing the process', async () => {
                await useConsoleServer(404);
                const error = await adapter.connect().then(() => undefined, (e: Error) => e);
                expect(error?.message).to.include('Error with connection to: ').and.to.include('Unexpected server response: 404');
                expect(consoleServer.connectionCount).to.equal(1);
            });

            it('retries when the cloud emulator is temporarily unavailable', async () => {
                await useConsoleServer(503, 502);
                await adapter.connect();
                expect(consoleServer.connectionCount).to.equal(3);
            });

            it('gives up when the cloud emulator never becomes available', async () => {
                await useConsoleServer(...new Array(100).fill(503));
                const error = await adapter.connect().then(() => undefined, (e: Error) => e);
                expect(error?.message).to.include('Unexpected server response: 503');
                expect(consoleServer.connectionCount).to.equal(10);
            });

            it('stops retrying once the adapter is destroyed', async () => {
                await useConsoleServer(...new Array(100).fill(503));
                adapter['consoleRetryDelay'] = 100;
                const connectPromise = adapter.connect().then(() => undefined, (e: Error) => e);
                await util.sleep(50);
                await adapter.destroy();
                expect((await connectPromise)?.message).to.include('Unexpected server response: 503');
                expect(consoleServer.connectionCount).to.equal(1);
            });
        });

        describe('early app exit', () => {
            let exitCount: number;

            beforeEach(async () => {
                sinon.stub(adapter as any, 'settleCompileClient').resolves('');
                sinon.stub(adapter as any, 'createRokuDeploySocket').returns(new FakeRokuDeploySocket());
                exitCount = 0;
                adapter.on('app-exit', () => exitCount++);
                await adapter.processTelnetOutput();
            });

            const compileComplete = `12-17 22:30:56.700 sdkl [beacon.signal] |AppCompileComplete --------> Duration(122 ms)\r\n`;
            const crash = `12-17 22:30:56.912 app  [scrpt.ctx.run.exit] UI: Exiting 'XXXXXX', id 'dev', EXIT_APP_ERROR, thrd 28634\r\n`;

            async function receive(text: string) {
                adapter['compileClient'].emit('data', Buffer.from(text));
                //the adapter waits a little while before emitting 'app-exit'
                await util.sleep(250);
            }

            it('emits a single `app-exit` when the app exits before opening the debug protocol port', async () => {
                await receive(compileComplete + crash);
                expect(exitCount).to.equal(1);
                await receive(crash);
                expect(exitCount).to.equal(1);
            });

            it('emits `app-exit` when the app starts and exits in the same chunk of output', async () => {
                await receive(`------ Compiling dev 'XXXXXX' ------\r\n${compileComplete}------ Running dev 'XXXXXX' main ------\r\n${crash}`);
                expect(exitCount).to.equal(1);
            });

            it('ignores the exit of the app that was running before this launch', async () => {
                await receive(crash + compileComplete);
                expect(exitCount).to.equal(0);
            });

            it('ignores the user leaving the app, because they can come back and finish the launch', async () => {
                await receive(compileComplete + crash.replace('EXIT_APP_ERROR', 'EXIT_USER_NAV'));
                expect(exitCount).to.equal(0);
            });

            it('leaves exits to the debug protocol client once the port is open', async () => {
                await receive(`${compileComplete}12-17 22:30:56.800 sdkl [plg.dbg.conn.wait] Waiting for debugger on 192.168.1.32:8082\r\n`);
                await receive(crash);
                expect(exitCount).to.equal(0);
            });
        });
    });

    describe('getThreads', () => {
        //Regression test for DAP crash: unhandledRejection - Cannot get threads: debugger is not paused.
        //adapter.emit('suspend') defers the actual event delivery via setTimeout(0). If isStopped
        //flips from true to false during that window (auto-continue on entry breakpoint, rapid
        //step, etc.), the suspend handler — which calls getThreads — throws an unhandled rejection.
        //See https://github.com/rokucommunity/vscode-brightscript-language/issues/798
        it('does not throw "Cannot get threads" when isStopped flips false between emit and the suspend handler running', async () => {
            await initialize();

            //mirror what BrightScriptDebugSession.onSuspend does: call getThreads from the suspend handler
            let handlerError: Error | undefined;
            adapter.on('suspend', async () => {
                try {
                    await adapter.getThreads();
                } catch (e) {
                    handlerError = e as Error;
                }
            });

            //synchronously trigger the adapter's internal 'suspend' listener — this schedules adapter.emit('suspend') via setTimeout(0)
            adapter['client']['emitter'].emit('suspend', {});
            //before the setTimeout fires, the debugger transitions back to running (e.g. auto-continue
            //on entry breakpoint kicked off by a previous suspend, or a rapid step request)
            adapter['client'].isStopped = false;

            //let the setTimeout(0) fire and the async suspend handler complete
            await util.sleep(50);

            expect(
                handlerError?.message ?? ''
            ).to.not.include('Cannot get threads: debugger is not paused');
        });
    });

});
