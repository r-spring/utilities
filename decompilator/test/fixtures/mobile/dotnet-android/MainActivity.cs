// Fixture for the .NET for Android integration test: replaces the MainActivity that
// `dotnet new android` makes (test/fixtures/mobile/dotnet-android.sh).
namespace DecompilatorFixture;

[Activity(Label = "@string/app_name", MainLauncher = true)]
public class MainActivity : Activity
{
    protected override void OnCreate(Bundle? savedInstanceState)
    {
        base.OnCreate(savedInstanceState);
        var text = new TextView(this) { Text = Greeter.Greet("hangar") };
        SetContentView(text);
    }
}

public static class Greeter
{
    public static string Greet(string where) => $"Hello from the {where}, built for Decompilator";
}
