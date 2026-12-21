"""Run from the repository root with `python tests/browser/assistant.py`.

Requires Node, installed project dependencies, PostgreSQL, and Python Playwright.
Install the default browser with `python -m playwright install chromium --only-shell`.
For Firefox, run `python -m playwright install firefox` and then
`BROWSER=firefox python tests/browser/assistant.py`.
The test creates and drops its own database and uses a scripted model.
"""

import json
import os
from pathlib import Path
import selectors
import subprocess
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright


def check_order_route(page, *, selected_filter="all", paged=False):
    order_id = page.locator(".order-id").inner_text()
    page.wait_for_url("**/#/orders/" + order_id + "*")
    route = urlsplit(urlsplit(page.url).fragment)
    assert route.path == "/orders/" + order_id
    params = parse_qs(route.query)
    assert params.get("filter", ["all"]) == [selected_filter]
    assert ("cursor" in params) == paged
    return order_id


def exercise_mobile(browser, url, tokens):
    mobile = browser.new_page(viewport={"width": 360, "height": 740}, has_touch=True)
    mobile.goto(url)
    mobile.get_by_label("Restaurant token").fill(tokens[0])
    mobile.get_by_role("button", name="Connect", exact=True).tap()
    expect(mobile.locator(".order-detail")).to_be_visible()
    expect(mobile.get_by_role("button", name="Switch restaurant")).to_be_visible()
    mobile.get_by_role("button", name="Settings", exact=True).tap()
    mobile.wait_for_url("**/#/settings")
    mobile.reload()
    expect(mobile.locator(".venue")).to_have_text("Linden Kitchen")
    closed = mobile.get_by_label("Monday closed")
    closed.check()
    expect(mobile.get_by_label("Close Monday")).to_be_disabled()
    closed.uncheck()
    expect(mobile.get_by_label("Close Monday")).to_be_enabled()
    prep = mobile.get_by_label("Preparation time (min)", exact=True)
    prep.fill("23")
    close_monday = mobile.get_by_label("Close Monday")
    close_monday.fill("21:30")
    save = mobile.get_by_role("button", name="Save settings", exact=True)
    expect(save).to_have_count(1)
    expect(mobile.locator("form.settings > footer").filter(has=save)).to_have_count(1)
    save.scroll_into_view_if_needed()
    before = save.bounding_box()
    save.tap()
    expect(mobile.get_by_text("Settings saved.")).to_be_in_viewport()
    assert save.bounding_box() == before, "Save feedback moved the button"
    close_monday.fill("22:00")
    expect(mobile.get_by_text("Settings saved.")).to_have_count(0)
    assert mobile.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
    mobile.reload()
    expect(prep).to_have_value("23")
    expect(close_monday).to_have_value("21:30")
    mobile.close()


def exercise(browser, url, tokens):
    token = tokens[0]
    page = browser.new_page()
    page.set_default_timeout(10_000)
    # Keep only a boolean result so a failed assertion never prints a credential.
    exposed = []
    page.on("framenavigated", lambda frame: exposed.append(any(t in frame.url for t in tokens)))
    page.goto(url)
    expect(page.get_by_role("button", name="Help")).to_have_count(0)
    page.get_by_label("Restaurant token").fill(token)
    page.get_by_role("button", name="Connect", exact=True).click()
    queue = page.get_by_label("Filter orders")
    expect(page.locator(".ticket")).to_have_count(25)
    expect(page.locator(".order-detail em")).to_have_text("Pending")
    linden_id = check_order_route(page)
    history = page.get_by_role("button", name="Order history")
    expect(history).to_have_attribute("aria-expanded", "false")
    expect(page.locator(".event").first).to_be_hidden()
    history.click()
    expect(page.locator(".event").first).to_contain_text("Sample checkout")
    page.locator(".ticket").nth(1).click()
    expect(page.locator(".order-detail em")).to_have_text("Accepted")
    expect(history).to_have_attribute("aria-expanded", "false")
    second_id = check_order_route(page)
    assert second_id != linden_id
    page.go_back()
    expect(page.locator(".order-id")).to_have_text(linden_id)
    page.go_forward()
    expect(page.locator(".order-id")).to_have_text(second_id)

    page.get_by_role("button", name="Older").click()
    expect(page.locator(".ticket")).to_have_count(23)
    older_ticket = page.locator(".ticket").nth(2)
    older_ticket.click()
    expect(older_ticket).to_have_attribute("aria-pressed", "true")
    older_id = check_order_route(page, paged=True)
    page.reload()
    expect(page.locator(".order-id")).to_have_text(older_id)
    expect(older_ticket).to_have_attribute("aria-pressed", "true")
    expect(page.locator(".ticket")).to_have_count(23)
    check_order_route(page, paged=True)
    page.get_by_role("button", name="Newer").click()
    expect(page.locator(".ticket")).to_have_count(25)
    queue.select_option("history")
    expect(queue).to_have_value("history")
    expect(page.locator(".order-detail em")).to_have_text("Completed")
    check_order_route(page, selected_filter="history")
    queue.select_option("active")
    expect(page.locator(".ticket")).to_have_count(5)
    expect(page.locator(".order-detail em")).to_have_text("Pending")
    check_order_route(page, selected_filter="active")
    page.reload()
    expect(queue).to_have_value("active")
    expect(page.locator(".ticket")).to_have_count(5)
    expect(page.locator(".order-id")).to_have_text(linden_id)
    page.get_by_role("button", name="Settings", exact=True).click()
    page.wait_for_url("**/#/settings")
    page.reload()

    timezone = page.get_by_role("textbox", name="Time zone", exact=True)
    pickup = page.get_by_role("checkbox", name="Pickup", exact=True)
    close_monday = page.get_by_role("textbox", name="Close Monday", exact=True)
    expect(timezone).to_have_value("Europe/Berlin")
    expect(pickup).to_be_checked()
    expect(close_monday).to_have_value("22:00")
    timezone.fill("Europe/Lisbon")
    pickup.uncheck()
    close_monday.fill("20:00")

    with page.expect_response(lambda response: response.url.endswith("/api/settings")) as reload:
        page.get_by_role("button", name="Reload", exact=True).click()
    reloaded = reload.value
    assert reloaded.ok
    assert reloaded.request.method == "GET"
    assert reloaded.json()["version"] == 1
    expect(timezone).to_have_value("Europe/Berlin")
    expect(pickup).to_be_checked()
    expect(close_monday).to_have_value("22:00")

    page.get_by_role("button", name="Assistant", exact=True).click()
    page.wait_for_url("**/#/assistant")
    page.reload()
    expect(page.get_by_label("Message", exact=True)).to_be_visible()
    page.go_back()
    expect(timezone).to_have_value("Europe/Berlin")
    page.go_forward()
    expect(page.get_by_label("Message", exact=True)).to_be_visible()

    def settings():
        response = page.request.get(
            url + "/api/settings", headers={"Authorization": "Bearer " + token}
        )
        assert response.ok
        return response.json()

    def send(shortcut):
        page.get_by_role("button", name=shortcut, exact=True).click()
        page.get_by_role("button", name="Send", exact=True).click()

    def expand_steps(tools):
        summary = page.get_by_text("Steps · " + tools, exact=True)
        steps_text = summary.locator("..").locator("pre")
        expect(steps_text).to_be_hidden()
        summary.click()
        expect(steps_text).to_be_visible()
        return json.loads(steps_text.inner_text())

    before = settings()
    new_conversation = page.get_by_role("button", name="New conversation", exact=True)
    expect(new_conversation).to_be_disabled()
    with page.expect_response("**/api/assistant") as first:
        send("Check delivery")
    [diagnosis] = expand_steps("diagnoseOrdering")
    assert diagnosis["args"] == {"mode": "delivery"}
    [check] = diagnosis["result"]["checks"]
    assert check["fulfillmentLocal"] == "Fri 22:05"
    assert [entry["code"] for entry in check["blockers"]] == ["OUTSIDE_HOURS"]
    assert first.value.json()["outcome"] == "answer"
    expect(page.locator(".reply").first).to_contain_text("cannot order now")
    expect(page.locator(".reply").first).to_contain_text(check["blockers"][0]["message"])

    # The follow-up continues the same conversation.
    with page.expect_response("**/api/assistant") as second:
        send("Adjust pricing")
    conversation = first.value.json()["conversationId"]
    assert second.value.request.post_data_json["conversationId"] == conversation
    assert second.value.json()["conversationId"] == conversation
    review = page.locator(".review").first
    expect(review.get_by_role("heading")).to_have_text("Linden Kitchen · Review")
    expect(review.locator(".row")).to_have_count(2)
    expect(review.get_by_text("Delivery minimum", exact=True)).to_be_visible()
    expect(review.get_by_text("€15.00 → €20.00", exact=True)).to_be_visible()
    expect(review.get_by_text("Delivery fee", exact=True)).to_be_visible()
    expect(review.get_by_text("€2.00 → €3.50", exact=True)).to_be_visible()
    expect(new_conversation).to_be_disabled()
    assert settings() == before

    [proposed] = expand_steps("proposeSettingsChange")
    assert proposed["args"] == {
        "changes": [
            {"setting": "deliveryMinimum", "value": "20"},
            {"setting": "deliveryFee", "value": "3.50"},
        ]
    }
    assert proposed["result"]["state"] == "pending"
    proposal_path = "/api/proposals/" + proposed["result"]["proposalId"] + "/decision"

    with page.expect_response(lambda response: response.url.endswith(proposal_path)) as decision:
        review.get_by_role("button", name="Confirm change", exact=True).click()
    receipt = decision.value
    assert receipt.ok
    assert receipt.request.post_data_json == {"decision": "confirm"}
    outcome = receipt.json()
    assert outcome["state"] == "confirmed"
    assert outcome["resultVersion"] == before["version"] + 1
    expect(review.get_by_text(f"Confirmed · Version {outcome['resultVersion']}", exact=True)).to_be_visible()
    expect(review.get_by_role("button", name="Confirm change")).to_have_count(0)
    expect(review.get_by_role("heading")).to_have_text("Linden Kitchen · Decision")
    expect(review).not_to_contain_text("Expires")
    assert settings() == {
        **before,
        "deliveryMinimumCents": 2000,
        "deliveryFeeCents": 350,
        "version": outcome["resultVersion"],
    }
    # A new conversation clears the exchanges and sends no conversation ID.
    new_conversation.click()
    expect(page.locator(".reply")).to_have_count(0)
    with page.expect_response("**/api/assistant") as fresh:
        send("Check delivery")
    assert "conversationId" not in fresh.value.request.post_data_json
    assert fresh.value.json()["conversationId"] != conversation

    switch = page.get_by_role("button", name="Switch restaurant", exact=True)
    switch.click()
    dialog = page.get_by_role("dialog")
    dialog.get_by_label("Restaurant token").fill("invalid-token")
    dialog.get_by_role("button", name="Connect", exact=True).click()
    expect(dialog.get_by_role("alert")).to_be_visible()
    dialog.get_by_role("button", name="Cancel").click()
    expect(page.locator(".venue")).to_have_text("Linden Kitchen")
    page.get_by_role("button", name="Orders", exact=True).click()
    expect(page.locator(".order-detail")).to_be_visible()
    page.get_by_role("button", name="Accept", exact=True).click()
    expect(page.locator(".order-detail em")).to_have_text("Accepted")
    history.click()
    expect(page.locator(".event").last).to_contain_text("Restaurant staff")

    switch.click()
    expect(dialog.get_by_label("Restaurant token")).to_have_value("")
    dialog.get_by_label("Restaurant token").fill(tokens[1])
    dialog.get_by_role("button", name="Connect", exact=True).click()
    expect(page.locator(".venue")).to_have_text("Cais Noodle Bar")
    cais_id = check_order_route(page)
    assert cais_id != linden_id
    page.reload()
    expect(page.locator(".venue")).to_have_text("Cais Noodle Bar")
    expect(page.locator(".order-id")).to_have_text(cais_id)
    history.click()
    expect(page.locator(".event").first).to_contain_text("automatically accepted")

    # A bookmarked order from the previous venue must not restore that venue's access.
    page.goto(url + "/#/orders/" + linden_id)
    page.wait_for_url("**/#/orders/" + cais_id + "*")
    expect(page.get_by_role("alert")).to_contain_text("linked order is unavailable")
    page.goto(url + "/#/orders/" + cais_id + "?cursor=" + linden_id)
    page.wait_for_url(url + "/#/orders/" + cais_id)
    page.goto(url + "/#/orders/11111111-1111-1111-1111-111111111111")
    page.wait_for_url(url + "/#/orders/" + cais_id)
    expect(page.locator(".venue")).to_have_text("Cais Noodle Bar")
    expect(page.locator(".order-id")).to_have_text(cais_id)
    page.get_by_role("button", name="Assistant", exact=True).click()
    expect(page.locator(".review")).to_have_count(0)
    switch.click()
    dialog.get_by_role("button", name="Sign out").click()
    expect(page.get_by_label("Restaurant token")).to_have_value("")
    assert not urlsplit(page.url).fragment
    page.reload()
    expect(page.get_by_label("Restaurant token")).to_be_visible()
    expect(page.locator(".venue")).to_have_count(0)

    # A temporary outage must not erase the connection, but an expired token must.

    page.get_by_label("Restaurant token").fill(token)
    page.get_by_role("button", name="Connect", exact=True).click()
    expect(page.locator(".order-id")).to_have_text(linden_id)
    page.route(
        "**/api/restaurant",
        lambda route: route.fulfill(status=503, json={"code": "SERVICE_UNAVAILABLE", "message": "Temporarily unavailable."}),
        times=1,
    )
    page.reload()
    page.get_by_role("button", name="Retry connection").click()
    expect(page.locator(".order-id")).to_have_text(linden_id)
    page.route(
        "**/api/restaurant",
        lambda route: route.fulfill(status=401, json={"code": "UNAUTHORIZED", "message": "Expired."}),
        times=1,
    )
    with page.expect_response("**/api/restaurant") as expired:
        page.reload()
    assert expired.value.status == 401
    expect(page.get_by_label("Restaurant token")).to_be_visible()
    page.reload()
    expect(page.get_by_label("Restaurant token")).to_be_visible()
    assert not any(exposed)
    page.close()


def exercise_reconciliation(browser, url, tokens):
    page = browser.new_page()
    page.set_default_timeout(10_000)
    page.goto(url)
    page.get_by_label("Restaurant token").fill(tokens[0])

    def button(name):
        return page.get_by_role("button", name=name, exact=True)

    button("Connect").click()
    order_id = page.locator(".order-id").inner_text()
    button("Assistant").click()
    review = page.locator(".review").first

    def read(path):
        response = page.request.get(
            url + "/api/" + path, headers={"Authorization": "Bearer " + tokens[0]}
        )
        assert response.ok
        return response.json()

    def submit():
        with page.expect_response("**/api/assistant") as response:
            button("Send").click()
        return url + "/api/proposals/" + response.value.json()["proposal"]["id"]

    def lose_reply(route):
        # Send the real request to PostgreSQL first, then drop the committed response.
        receipt = route.fetch()
        assert receipt.ok and receipt.json()["state"] == "confirmed"
        route.abort()

    before = read("settings")
    # A request lost before arrival has a pending receipt, not a confirmed or failed action.
    button("Adjust pricing").click()
    proposal = submit()
    page.route(proposal + "/decision", lambda route: route.abort(), times=1)
    with page.expect_response(proposal) as pending:
        button("Decline").click()
    assert pending.value.json()["state"] == "pending"
    expect(review.get_by_role("alert")).to_contain_text("Outcome unverified")
    expect(button("Confirm change")).to_have_count(0)
    button("Retry decline").click()
    expect(review.get_by_role("status")).to_have_text("Declined")
    assert read("settings") == before

    button("Adjust pricing").click()
    proposal = submit()
    page.route(proposal + "/decision", lose_reply, times=1)
    with page.expect_response(proposal) as recovered:
        button("Confirm change").click()
    assert recovered.value.request.method == "GET"
    assert recovered.value.json()["state"] == "confirmed"
    expect(review.get_by_role("status")).to_contain_text("Confirmed")
    assert read("settings") == {
        **before,
        "deliveryMinimumCents": 2000,
        "deliveryFeeCents": 350,
        "version": before["version"] + 1,
    }

    before_order = read("orders/" + order_id)
    page.get_by_label("Message", exact=True).fill("Cancel order " + order_id)
    proposal = submit()
    page.route(proposal + "/decision", lose_reply, times=1)
    page.route(proposal, lambda route: route.abort(), times=1)
    button("Confirm change").click()
    expect(review.get_by_role("alert")).to_contain_text("Outcome unverified")
    expect(review.get_by_role("status")).to_have_count(0)
    expect(button("Decline")).to_have_count(0)
    expect(button("Send")).to_be_disabled()
    committed = read("orders/" + order_id)
    assert committed["status"] == "cancelled"
    assert len(committed["events"]) == len(before_order["events"]) + 1
    with page.expect_response(proposal + "/decision") as retry:
        button("Retry confirmation").click()
    assert retry.value.request.post_data_json == {"decision": "confirm"}
    expect(review.get_by_role("status")).to_contain_text("Confirmed")
    assert read("orders/" + order_id) == committed
    page.close()


def run_server(browser, check):
    repository = Path(__file__).resolve().parents[2]
    with subprocess.Popen(
        ["node", "--import", "tsx", "tests/browser/assistant-server.ts"],
        cwd=repository,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    ) as server:
        try:
            with selectors.DefaultSelector() as readiness:
                readiness.register(server.stdout, selectors.EVENT_READ)
                if not readiness.select(timeout=30):
                    raise RuntimeError("Browser test server startup timed out")
            ready = server.stdout.readline()
            if not ready:
                raise RuntimeError("Browser test server exited before it was ready")
            config = json.loads(ready)
            check(browser, config["url"], config["tokens"])
        finally:
            server.stdin.close()
            try:
                if server.wait(timeout=20):
                    raise RuntimeError("Browser test server failed")
            except subprocess.TimeoutExpired:
                server.kill()
                raise


if __name__ == "__main__":
    engine = os.environ.get("BROWSER", "chromium")
    if engine not in ("chromium", "firefox"):
        raise SystemExit("Set BROWSER to chromium or firefox.")
    with sync_playwright() as playwright:
        with playwright[engine].launch() as browser:
            run_server(browser, exercise)
            run_server(browser, exercise_mobile)
            run_server(browser, exercise_reconciliation)
    print(f"Order queue, assistant, mobile settings and lost-response checks passed in {engine}")
