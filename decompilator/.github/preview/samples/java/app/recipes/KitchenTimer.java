package app.recipes;

import java.time.Duration;
import java.util.Timer;
import java.util.TimerTask;

/** Runs a reminder after a wait. */
class KitchenTimer {
    private final Timer timer = new Timer("kitchen", true);

    void startAfter(Duration wait, Runnable reminder) {
        timer.schedule(new TimerTask() {
            @Override
            public void run() {
                reminder.run();
            }
        }, wait.toMillis());
    }
}
