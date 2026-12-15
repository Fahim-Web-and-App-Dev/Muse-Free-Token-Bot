const INTERVAL_MS = Math.max(1000, Number(process.env.WORKER_INTERVAL_MS || 5000));
function createWorker({ db, taskManager, executeAiPlan, notifyTaskResult }) {
  let timer = null;
  let busy = false;
  let stopped = false;
  async function runOne() {
    if (busy || stopped || !db.open) return;
    busy = true;
    let task = null;
    try {
      task = taskManager.claimNext();
      if (!task) return;
      const payload = JSON.parse(task.payload_json || "{}");
      let result;
      switch (task.task_type) {
        case "ai_plan_execution": {
          if(typeof executeAiPlan!=="function") throw new Error("AI execution adapter is not configured.");
          result=await executeAiPlan({
            planId:Number(payload.planId),
            telegramId:String(task.telegram_id),
            onProgress:async message=>{if(typeof notifyTaskResult==="function")await notifyTaskResult(task.telegram_id,message);}
          });
          break;
        }
        case "database_integrity_check": {
          const rows = db.pragma("integrity_check");
          const ok = rows.length === 1 && rows[0].integrity_check === "ok";
          if (!ok) throw new Error("SQLite integrity check reported an issue.");
          result = "SQLite integrity check passed.";
          break;
        }
        case "request_summary": {
          const rows = db.prepare("SELECT status, COUNT(*) AS count FROM topup_requests GROUP BY status").all();
          result = JSON.stringify(Object.fromEntries(rows.map(row => [row.status, row.count])));
          break;
        }
        case "cleanup_old_tasks": {
          const retentionDays = Math.min(365, Math.max(7, Number(payload.retentionDays || 30)));
          const deleted = db.prepare(
            "DELETE FROM automation_tasks WHERE status IN ('completed','failed','cancelled') AND updated_at < datetime('now', ?)"
          ).run("-" + retentionDays + " days").changes;
          result = "Removed " + deleted + " terminal task record(s) older than " + retentionDays + " days.";
          break;
        }
        default:
          throw new Error("No worker handler is registered for task type: " + task.task_type);
      }
      taskManager.complete(task.id, result);
      console.log("[worker] Task #" + task.id + " completed: " + result);
      if(typeof notifyTaskResult==="function"){
        try{await notifyTaskResult(task.telegram_id,"Automation task #"+task.id+" completed.\n"+String(result).slice(0,3000));}
        catch(error){console.warn("[worker] Completion notification failed:",error.message);}
      }
    } catch (error) {
      if (task) {
        taskManager.fail(task.id, error.message);
        console.error("[worker] Task #" + task.id + " failed:", error.message);
        if(typeof notifyTaskResult==="function"){
          try{await notifyTaskResult(task.telegram_id,"Automation task #"+task.id+" failed: "+String(error.message).slice(0,1500));}
          catch(notificationError){console.warn("[worker] Failure notification failed:",notificationError.message);}
        }
      } else {
        console.error("[worker] Queue poll failed:", error);
      }
    } finally {
      busy = false;
    }
  }
  return {
    start() {
      if (timer || stopped) return;
      console.log("[worker] Started; poll interval " + INTERVAL_MS + "ms.");
      timer = setInterval(runOne, INTERVAL_MS);
      runOne();
    },
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
      while (busy) await new Promise(resolve => setTimeout(resolve, 50));
      console.log("[worker] Stopped.");
    }
  };
}
module.exports = { createWorker };
