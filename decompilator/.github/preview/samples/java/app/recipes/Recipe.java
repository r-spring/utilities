package app.recipes;

import java.time.Duration;

/** One dish of a dinner. */
public record Recipe(String name, Duration cookingTime, int servings) {
}
