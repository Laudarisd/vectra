using System.Text.Json;
using System.Windows;
using Vectra.Codex;
using Vectra.Core;

namespace Vectra.Desktop;

// Messages coming from the Codex app-server: progress events and approval questions.
public partial class MainWindow
{
    // Handle one Codex event on the UI thread.
    private async void HandleEvent(string method, JsonElement args)
    {
        if (closing || IsOwnModel)
            return;
        try
        {
            if (method is "account/updated" or "account/login/completed")
            {
                if (method == "account/login/completed")
                {
                    loginId = null;
                    Log("Sign-in event: " + ReadableText.Json(args));
                }
                await ReadAccountAsync();
                return;
            }
            if (method == "account/rateLimits/updated")
            {
                Log("Subscription allowance updated by Codex.");
                return;
            }

            // Ignore events that belong to a different conversation.
            var eventThread = args.Text("threadId");
            if (eventThread.Length > 0 && eventThread != threadId)
                return;
            switch (method)
            {
                case "turn/started":
                    turnId = args.Field("turn").Text("id");
                    SetBusy(true);
                    break;
                case "item/agentMessage/delta":
                    AppendAnswerDelta(args);
                    break;
                case "item/started":
                    Log("Started: " + args.Field("item").Text("type"));
                    break;
                case "item/completed":
                    ShowCompletedItem(args.Field("item"));
                    break;
                case "item/commandExecution/outputDelta":
                    Log(Truncate(args.Text("delta"), 4000));
                    break;
                case "turn/diff/updated":
                    ChangesBox.Text = args.Text("diff");
                    break;
                case "turn/plan/updated":
                    Log("Plan: " + Truncate(ReadableText.Json(args), 6000));
                    break;
                case "turn/completed":
                    await FinishTurnAsync(args.Field("turn"));
                    break;
                case "error":
                    Log("Engine error: " + Truncate(ReadableText.Json(args), 6000));
                    break;
            }
        }
        catch (Exception ex)
        {
            Log("Event error: " + ex.Message);
        }
    }

    // Add a streamed piece of text to the answer it belongs to.
    private void AppendAnswerDelta(JsonElement args)
    {
        var itemId = args.Text("itemId");
        if (!answers.TryGetValue(itemId, out var text))
        {
            text = AddMessage("Vectra", "");
            answers[itemId] = text;
        }

        // The Tag holds the raw text so far; the box shows the same text while streaming.
        text.Tag = (text.Tag as string ?? "") + args.Text("delta");
        text.Text = (string)text.Tag;
        ChatScroll.ScrollToEnd();
    }

    // Show a finished item: the final answer, a plan, or a line in the activity log.
    private void ShowCompletedItem(JsonElement item)
    {
        var kind = item.Text("type");
        if (kind == "agentMessage")
        {
            if (answers.TryGetValue(item.Text("id"), out var answer))
            {
                answer.Tag = item.Text("text");
                answer.Text = ReadableText.Normalize(item.Text("text"));
            }
            else
            {
                answers[item.Text("id")] = AddMessage("Vectra", item.Text("text"));
            }
        }
        else if (kind == "plan")
        {
            AddMessage("Plan", item.Text("text"));
        }
        else if (kind != "userMessage")
        {
            Log("Completed: " + kind + "\n" + Truncate(ReadableText.Json(item), 6000));
        }
    }

    // The turn ended: show its status, rescan the workspace and refresh the history.
    private async Task FinishTurnAsync(JsonElement turn)
    {
        turnId = null;
        SetBusy(false);
        StatusLabel.Text = "Turn " + turn.Text("status");
        if (turn.Text("status") == "failed")
            AddMessage("Error", ReadableText.Json(turn.Field("error")));
        await ScanAsync(false);
        if (signedIn)
            await LoadHistoryAsync();
    }

    // Ask the user to approve a Codex command or file change.
    private object HandleApproval(string method, JsonElement args)
    {
        // Unknown server requests are rejected rather than auto-approved.
        if (method is not ("item/commandExecution/requestApproval" or "item/fileChange/requestApproval"))
            throw new InvalidOperationException("Unsupported approval request: " + method);

        // Requests that do not belong to the running turn are declined without asking.
        if (!busy || args.Text("threadId") != threadId || !signedIn || workspace is null)
            return new { decision = "decline" };
        var detail = Truncate(ReadableText.Json(args), 16000);
        var approved = MessageBox.Show(this, detail + "\n\nApprove this specific action?", "Codex approval", MessageBoxButton.YesNo, MessageBoxImage.Warning) == MessageBoxResult.Yes;
        return new { decision = approved ? "accept" : "decline" };
    }
}
