package local.pickcode.assistant;

import org.mozilla.javascript.Context;
import org.mozilla.javascript.ContextFactory;
import org.mozilla.javascript.Function;
import org.mozilla.javascript.Script;
import org.mozilla.javascript.Scriptable;
import org.mozilla.javascript.ScriptableObject;

/** Executes only the bundled ES5 engine. User rules are JSON, never JavaScript. */
public final class CoreEngine {
    private final String source;
    interface NanoClock { long now(); }
    private final NanoClock clock;
    private final GuardedFactory factory = new GuardedFactory();
    private Script compiled;
    public enum StopReason { TIMEOUT, INTERRUPTED }
    public interface PhaseObserver {
        void record(String phase, long durationMs, boolean success);
        default void stopped(String phase, long durationMs, StopReason reason) { record(phase, durationMs, false); }
    }

    static void phase(PhaseObserver observer, String phase, long startedAt, boolean success) {
        phase(observer, phase, startedAt, success, null);
    }

    private static void phase(PhaseObserver observer, String phase, long startedAt, boolean success, StopReason reason) {
        if (observer == null) return;
        long durationMs = Math.max(0, (System.nanoTime() - startedAt) / 1_000_000);
        try {
            if (!success && reason != null) observer.stopped(phase, durationMs, reason);
            else observer.record(phase, durationMs, success);
        }
        catch (RuntimeException ignored) { /* Diagnostics cannot prevent a local commit. */ }
    }

    public CoreEngine(String source) { this(source, System::nanoTime); }
    CoreEngine(String source, NanoClock clock) { this.source = source; this.clock = clock; }

    public String dispatch(String state, String request) {
        return invoke("dispatch", state, request);
    }

    public String dispatch(String state, String request, String committedProjection, PhaseObserver observer) {
        return run((cx, scope, core) -> Context.toString(((Function)
                ScriptableObject.getProperty(core, "dispatch")).call(cx, scope, core,
                new Object[]{state, request, committedProjection})), observer);
    }

    public String validateCandidate(String candidate, String sample, String expected) {
        return run((cx, scope, core) -> {
            Object parsed = ((Function) ScriptableObject.getProperty(
                    (Scriptable) ScriptableObject.getProperty(scope, "JSON"), "parse"))
                    .call(cx, scope, scope, new Object[]{candidate});
            Object result = ((Function) ScriptableObject.getProperty(core, "validateCandidate"))
                    .call(cx, scope, core, new Object[]{parsed, sample, expected});
            Scriptable json = (Scriptable) ScriptableObject.getProperty(scope, "JSON");
            return Context.toString(((Function) ScriptableObject.getProperty(json, "stringify"))
                    .call(cx, scope, json, new Object[]{result}));
        });
    }

    public String parse(String sample) {
        return run((cx, scope, core) -> {
            Object result = ((Function) ScriptableObject.getProperty(core, "parse"))
                    .call(cx, scope, core, new Object[]{sample});
            Scriptable json = (Scriptable) ScriptableObject.getProperty(scope, "JSON");
            return Context.toString(((Function) ScriptableObject.getProperty(json, "stringify"))
                    .call(cx, scope, json, new Object[]{result}));
        });
    }

    private String invoke(String name, String... values) {
        return run((cx, scope, core) -> Context.toString(((Function)
                ScriptableObject.getProperty(core, name)).call(cx, scope, core, values)));
    }

    private interface Operation { String apply(Context cx, Scriptable scope, Scriptable core); }

    private String run(Operation operation) {
        return run(operation, null);
    }

    // Only share the compiled program. Each execution creates its own globals and closures.
    private synchronized Script script(Context cx) {
        if (compiled == null) compiled = cx.compileString(source, "pickcode-core.js", 1, null);
        return compiled;
    }

    private final class Guard {
        final long startedAt = clock.now();
        StopReason stopped;
    }

    private final class GuardedFactory extends ContextFactory {
        @Override protected Context makeContext() {
            Context cx = super.makeContext();
            cx.setOptimizationLevel(-1);
            cx.setLanguageVersion(Context.VERSION_ES6);
            cx.setInstructionObserverThreshold(10_000);
            cx.setClassShutter(name -> false);
            return cx;
        }
        @Override protected void observeInstructionCount(Context cx, int count) {
            Guard guard = (Guard) cx.getThreadLocal(this);
            if (Thread.currentThread().isInterrupted()) guard.stopped = StopReason.INTERRUPTED;
            else if (clock.now() - guard.startedAt > 20_000_000_000L) guard.stopped = StopReason.TIMEOUT;
            else return;
            throw new IllegalStateException("处理超时，请减少本次数据量");
        }
    }

    private String run(Operation operation, PhaseObserver observer) {
        Guard guard = new Guard();
        return factory.call(cx -> {
            // Rhino can reuse a context already entered on this thread, including in observer callbacks.
            if (cx.getFactory() != factory) throw new IllegalStateException("本地解析引擎上下文不匹配");
            Object previous = cx.getThreadLocal(factory);
            cx.putThreadLocal(factory, guard);
            try {
                return execute(cx, operation, observer, guard);
            } finally {
                if (previous == null) cx.removeThreadLocal(factory);
                else cx.putThreadLocal(factory, previous);
            }
        });
    }

    private String execute(Context cx, Operation operation, PhaseObserver observer, Guard guard) {
        long startedAt = System.nanoTime();
        boolean success = false;
        Scriptable scope, core;
        try {
            scope = cx.initSafeStandardObjects();
            script(cx).exec(cx, scope);
            core = (Scriptable) ScriptableObject.getProperty(scope, "PickCodeCore");
            success = true;
        } finally { phase(observer, "core_init", startedAt, success, guard.stopped); }
        startedAt = System.nanoTime(); success = false;
        try {
            String result = operation.apply(cx, scope, core);
            success = true;
            return result;
        } finally { phase(observer, "core_execute", startedAt, success, guard.stopped); }
    }
}
