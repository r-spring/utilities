package app.recipes;

import java.time.Duration;
import java.util.Comparator;
import java.util.List;

/** Plans a dinner so that every dish is ready at the same time. */
public class RecipeBox {
    private final List<Recipe> recipes;
    private final KitchenTimer timer = new KitchenTimer();

    public RecipeBox(List<Recipe> recipes) {
        this.recipes = recipes;
    }

    public List<Recipe> slowestFirst() {
        return recipes.stream().sorted(Comparator.comparing(Recipe::cookingTime).reversed()).toList();
    }

    public void cook() {
        Duration longest = slowestFirst().get(0).cookingTime();
        for (Recipe recipe : slowestFirst()) {
            Duration wait = longest.minus(recipe.cookingTime());
            timer.startAfter(wait, () -> System.out.println("Time to start the " + recipe.name()));
        }
    }

    public static void main(String[] args) {
        RecipeBox dinner = new RecipeBox(List.of(
            new Recipe("lasagne", Duration.ofMinutes(55), 6),
            new Recipe("green salad", Duration.ofMinutes(10), 6),
            new Recipe("lemon tart", Duration.ofMinutes(40), 8)));
        dinner.cook();
    }
}
